---
layout: post
category: learning
series: Kubernetes Controller Deep Dive
series_order: 3
css: /assets/css/deep-dive.css
title: "Kubernetes API Server는 어떻게 요청자의 권한을 확인하는가?"
subtitle: "Kubernetes Controller Deep Dive #03 · Authorization & RBAC"
share-description: "Pod 생성 요청을 따라 API Server가 인증된 사용자와 요청 정보를 조합하고, RBAC에서 적용할 규칙을 찾아 인가 여부를 결정하는 과정을 살펴봅니다."
tags: [kubernetes, kubebuilder, RBAC, ServiceAccount, client-go]
---

## 1. 들어가며

[지난 글]({% post_url 2026-12-25-kubernetes-controller-authentication %})에서는 Controller가 `r.Create(ctx, pod)`를 호출했을 때 API Server가 어떻게 요청자를 확인하는지 살펴봤다. 인증을 마친 API Server는 지금 요청을 보낸 주체가 `platform` 네임스페이스의 `model-controller`라는 ServiceAccount임을 알게 됐다.

그런데 이 계정이 속한 곳은 `platform`이고, 생성하려는 `model-a` Pod가 속할 곳은 `default`다. 아래는 지난 글의 요청에서 필요한 부분만 남긴 예시다.

```http
POST /api/v1/namespaces/default/pods HTTP/1.1
Authorization: Bearer <ServiceAccount 토큰>
Content-Type: application/json

{"metadata":{"name":"model-a"}}
```

이 요청의 권한을 확인하려면 `platform`에서 규칙을 찾아야 할까, 아니면 `default`에서 찾아야 할까? 처음에는 ServiceAccount에 부여된 권한 목록을 읽어 보면 될 것 같았다. 그런데 지난 글에서 확인한 인증 결과에는 사용자 이름과 그룹은 있어도 어떤 일을 할 수 있는지는 적혀 있지 않았다.

이번에는 **API Server가 `platform/model-controller`에게 `default`에 Pod를 만들 권한이 있는지 어떻게 판단하는지** 따라가 봤다.

## 2. Kubernetes의 인가는 어떻게 동작할까?

인증(Authentication)이 요청자를 확인하는 과정이라면 인가(Authorization)는 그 요청자가 하려는 일을 허용할지 결정하는 과정이다. 그동안 Kubernetes에서 권한을 설정할 때마다 Role이나 RoleBinding을 작성하다 보니 인가와 RBAC를 거의 같은 의미로 생각했다.

그런데 Kubernetes v1.31.2의 [authorization/authorizer/interfaces.go에 정의된 `Authorizer`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/authorization/authorizer/interfaces.go#L82-L84)를 보면 Role도 Binding도 등장하지 않는다. 다음은 실제 인터페이스다.

```go
type Authorizer interface {
    Authorize(ctx context.Context, a Attributes) (authorized Decision, reason string, err error)
}
```

API Server는 누가 어떤 요청을 했는지 `Attributes`에 담아 `Authorize()`에 전달한다. 그러면 권한을 판단하는 구현체인 Authorizer가 판단 결과와 이유, 처리 중 발생한 오류를 반환한다. 역할에 따라 권한을 부여하는 RBAC(Role-Based Access Control)는 이 인터페이스를 구현한 여러 인가 방식 중 하나다.

### 여러 Authorizer를 사용하면 누가 최종 결정을 내릴까?

[Authorizer가 반환하는 판단 결과](https://kubernetes.io/docs/reference/access-authn-authz/authorization/)에는 허용(`Allow`)과 거부(`Deny`) 외에 `NoOpinion`이 있다. 처음에는 권한이 있거나 없거나 둘 중 하나일 텐데 왜 세 번째 값이 필요한지 이해가 잘 안 됐다.

예를 들어 API Server가 `--authorization-mode=Node,RBAC`로 설정돼 있다고 하자. [node/node_authorizer.go의 `NodeAuthorizer.Authorize()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/auth/authorizer/node/node_authorizer.go#L106-L116)는 먼저 요청자가 노드인지 확인한다. 이번 요청자는 kubelet이 아닌 Controller의 ServiceAccount이므로 Node Authorizer는 `NoOpinion`을 반환하고, 그다음 RBAC가 같은 요청 정보를 받는다.

두 Authorizer를 동시에 실행한 뒤 결과를 모으는 걸까? [authorization/union/union.go의 `Authorize()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/authorization/union/union.go#L45-L69)에서 반복문과 분기만 남겨 보면 다음과 같다. 오류와 판단 이유를 모으는 부분은 생략한 의사 코드다.

```go
for _, a := range authorizers {
    decision, _, _ := a.Authorize(ctx, attributes)
    switch decision {
    case Allow, Deny:
        return decision
    case NoOpinion:
        continue
    }
}
return NoOpinion
```

한 요청 안에서는 앞의 호출이 끝나야 다음 호출을 시작한다. `Allow`나 `Deny`가 나오면 즉시 종료한다. 가령 RBAC 뒤에 외부 서비스에 판단을 맡기는 Webhook Authorizer를 추가해도, RBAC가 이미 허용한 요청은 그 Webhook에 전달되지 않는다.

이번에는 Node 대신 Webhook과 RBAC만 사용하는 구성을 가정해 보자. 같은 요청을 RBAC는 허용하고 Webhook은 거부하도록 설정했다면, 둘 중 어느 쪽을 먼저 호출하는지에 따라 결과가 달라진다.

{% include controller/authorizer-chain.html %}

마지막 예시처럼 오류 없이 모두 `NoOpinion`을 반환하면 [filters/authorization.go의 `withAuthorization()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/endpoints/filters/authorization.go#L70-L98)이 `403 Forbidden`을 반환한다. **어떤 Authorizer가 명시적으로 거부한 것과 끝까지 허용한 Authorizer가 없어서 API Server가 거부한 것은 다르다.** 이 경우에는 토큰으로 신원을 확인하는 데 이미 성공했으므로 인증 실패를 나타내는 `401 Unauthorized`와도 구분된다.

## 3. API Server는 무엇을 기준으로 권한을 검사할까?

다시 `Node,RBAC` 구성으로 돌아가 보자. Node Authorizer가 판단을 넘겼을 때 RBAC Authorizer가 받는 `Attributes`에는 어떤 값이 들어 있을까?

### POST는 어떻게 create가 될까?

HTTP 요청에는 `POST`라고 적혀 있는데 내가 권한을 설정할 때 썼던 단어는 `create`였다. Kubernetes v1.31.2의 [request/requestinfo.go에 있는 `NewRequestInfo()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/endpoints/request/requestinfo.go#L129-L270)가 메서드와 URL을 해석해 `RequestInfo`를 만든다. 이번처럼 Pod 목록 경로에 POST를 보내면 Kubernetes에서 수행할 행위인 `verb`는 `create`가 된다.

같은 GET이라도 `/pods/model-a`처럼 이름이 있으면 `get`, `/pods`처럼 목록을 요청하면 `list`다. 목록 경로에 `?watch=true`를 붙여 변경 사항을 감시하면 `watch` 권한이 필요하다.

지난 글 끝에서 본 [filters/authorization.go의 `GetAuthorizerAttributes()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/endpoints/filters/authorization.go#L100-L123)는 같은 요청의 Context에서 두 가지 정보를 읽는다. `request.UserFrom(ctx)`로 인증 결과를, `request.RequestInfoFrom(ctx)`로 방금 살펴본 요청 정보를 가져온다. 둘을 합쳐 Authorizer에 전달할 값 중 일부를 적어 보면 다음과 같다.

{% include controller/authorization-attributes.html %}

처음에 헷갈렸던 두 네임스페이스는 서로 다른 곳에서 왔다. `platform`은 인증한 사용자 이름에 들어 있고 `default`는 URL에서 왔다.

### 생성할 Pod 이름은 왜 비어 있을까?

Controller에서 `pod.Name`에 `model-a`를 넣었으니 처음에는 `name`에도 이 값이 들어갈 거라고 생각했다. 그런데 조회 요청과 나란히 놓고 보니 차이가 보였다. `GET /pods/model-a`와 달리 `POST /pods`의 경로는 `pods`에서 끝난다. 생성할 이름은 아직 읽지 않은 요청 본문에 있다.

RBAC에는 `resourceNames`라는 이름 조건이 있다. 예를 들어 `get` 규칙에 `resourceNames: ["model-a"]`를 넣으면 해당 이름의 Pod 조회만 허용할 수 있다. 하지만 같은 조건을 `create` 규칙에 넣으면 **`model-a`를 생성하는 요청조차 그 규칙과 일치하지 않는다.** [공식 문서의 `resourceNames` 제약](https://kubernetes.io/docs/reference/access-authn-authz/rbac/#referring-to-resources)도 일반적인 리소스 생성과 이름이 경로에 포함되는 하위 리소스 요청을 구분한다.

## 4. RBAC는 어떻게 권한을 표현할까?

이제 요청에서 얻은 값과 비교할 규칙이 필요하다. RBAC에서는 Role이나 ClusterRole에 **어떤 리소스에 어떤 행위를 허용할지** 적고, Binding을 통해 그 규칙을 사용자나 그룹, ServiceAccount에 연결한다. Role은 특정 네임스페이스에 속하고 ClusterRole은 네임스페이스에 속하지 않는다.

이번 요청에 필요한 규칙을 직접 작성해 봤다. 아래 두 YAML은 설명을 위한 가상 구성이다. 다른 경로로는 이 계정에 Pod 생성 권한을 부여하지 않았다고 가정한다.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: manager-role
rules:
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["create"]
```

앞에서 확인한 `apiGroup`, `resource`, `verb`가 각각 `apiGroups`, `resources`, `verbs`에 들어갔다. Pod는 Core API Group에 속하므로 그룹 이름은 빈 문자열이다. 그런데 여기에는 `platform`도 `default`도 없다. ClusterRole을 만들었다는 이유만으로 이 계정이 모든 네임스페이스에 Pod를 만들 수 있는 걸까?

나는 처음에 ClusterRole은 Node와 같이 네임스페이스가 없는 리소스의 권한을 정의할 때 쓰고, ClusterRole을 사용하려면 반드시 ClusterRoleBinding이 필요하다고 생각했다. 그런데 [Kubernetes RBAC 문서](https://kubernetes.io/docs/reference/access-authn-authz/rbac/#rolebinding-and-clusterrolebinding)를 읽어 보니 **RoleBinding도 ClusterRole을 참조할 수 있었다.**

### 하나의 RoleBinding에 네임스페이스가 두 번 나온다

`manager-role`에 정의한 규칙을 `platform/model-controller`가 `default`에서만 사용할 수 있게 다음 RoleBinding으로 연결했다.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: create-pods
  namespace: default
subjects:
  - kind: ServiceAccount
    name: model-controller
    namespace: platform
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: manager-role
```

같은 `namespace`인데 한쪽에는 `default`, 다른 쪽에는 `platform`을 적었다. 두 필드를 따로 읽어 보니 역할이 구분됐다.

- `subjects[0].namespace: platform`은 **어느 계정인지** 구분한다. `default`에도 이름이 `model-controller`인 계정이 있을 수 있다. 두 계정은 서로 다른 요청자다.
- `metadata.namespace: default`는 **어디에서 권한을 쓸 수 있는지** 정한다. 이 RoleBinding이 부여하는 Pod 생성 권한은 `default`에서만 유효하다.

그런데 `roleRef`에는 `namespace`가 없다. Role을 참조하면 RoleBinding과 같은 네임스페이스에서 찾고, ClusterRole을 참조하면 네임스페이스와 무관하게 이름으로 찾기 때문이다. 실제로 [Kubernetes v1.31.2의 pkg/registry/rbac/validation/rule.go에 있는 `GetRoleReferenceRules()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/registry/rbac/validation/rule.go#L239-L262)는 `kind`에 따라 두 조회를 구분한다.

아래에서 첫 번째와 두 번째 구성을 비교하면 규칙을 어디에 정의하든 RoleBinding이 `default`에 있는 한 Pod를 생성할 수 있는 곳은 같다. 반면 첫 번째와 세 번째는 같은 ClusterRole을 쓰는데도 결과가 다르다. ClusterRoleBinding으로 연결하면 모든 네임스페이스에 Pod를 만들 수 있기 때문이다.

{% include controller/rbac-scope.html %}

ClusterRoleBinding은 Role을 참조할 수 없다. 반면 지금처럼 ClusterRole 하나를 두고 `dev`에도 RoleBinding을 추가하면, 같은 규칙을 복사하지 않고 `default`와 `dev` 두 곳에만 권한을 줄 수 있다.

### 여러 ServiceAccount에 권한을 주려면 어떻게 할까?

처음에는 Pod를 선택할 때처럼 ServiceAccount에 레이블을 붙이고 Binding에서 선택하면 될 것 같았다. 하지만 기본 RBAC의 `subjects`에는 레이블이나 어노테이션으로 계정을 선택하는 기능이 없다. 대신 `User`, `Group`, `ServiceAccount`를 여러 개 나열할 수 있다.

여기서 지난 글의 인증 결과를 다시 살펴봤다.

```yaml
username: system:serviceaccount:platform:model-controller
groups:
  - system:serviceaccounts
  - system:serviceaccounts:platform
  - system:authenticated
```

만약 `subjects`를 아래와 같이 바꾸면 `platform`에 속한 모든 ServiceAccount가 `default`에 Pod를 만들 수 있다. 인증 결과에 `system:serviceaccounts:platform` 그룹이 들어 있기 때문이다.

```yaml
subjects:
  - kind: Group
    apiGroup: rbac.authorization.k8s.io
    name: system:serviceaccounts:platform
```

나중에 `platform`에 추가되는 계정에도 같은 권한이 생긴다. 이번에는 Controller 하나에만 필요하므로 원래대로 `model-controller`를 직접 지정하겠다.

## 5. Kubebuilder의 RBAC 주석은 어떻게 실제 권한이 되는가?

지금까지는 규칙과 Binding을 직접 작성했다. 그런데 Controller를 개발할 때는 `manager-role`의 YAML을 직접 수정하는 대신 Go 코드에 다음과 같은 주석을 작성했다.

```go
// +kubebuilder:rbac:groups="",resources=pods,verbs=create
```

다시 보니 이 주석에는 `model-controller`도 `default`도 없다. 그러면 이 주석으로 앞에서 본 두 리소스 중 어디까지 만들어지는 걸까?

처음에는 `controller-gen`이 주석을 읽고 권한 규칙을 만든 다음 Controller가 사용하는 ServiceAccount에 연결까지 해 주는 줄 알았다. 그런데 Kubebuilder로 만든 프로젝트의 `config/rbac` 디렉터리에는 `role.yaml`과 `role_binding.yaml`이 따로 있었다. 두 파일 모두 주석을 바꿀 때마다 다시 만들어지는 걸까?

### controller-gen이 만드는 파일

[Kubebuilder v4.3.1의 예제 프로젝트](https://github.com/kubernetes-sigs/kubebuilder/tree/v4.3.1/testdata/project-v4)를 기준으로 살펴봤다. 아래는 이 프로젝트의 [Makefile에서 `manifests` 타깃](https://github.com/kubernetes-sigs/kubebuilder/blob/v4.3.1/testdata/project-v4/Makefile#L47-L50)을 발췌한 것이다.

```makefile
manifests: controller-gen ## Generate WebhookConfiguration, ClusterRole and CustomResourceDefinition objects.
	$(CONTROLLER_GEN) rbac:roleName=manager-role crd webhook paths="./..." output:crd:artifacts:config=config/crd/bases
```

`make manifests`를 실행하면 `controller-gen`이 Go 패키지를 읽는다. 이때 앞에서 작성한 것처럼 정해진 형식으로 쓴 주석을 **Marker**라고 한다. `+kubebuilder:rbac` Marker에서 권한 규칙을 읽고, `rbac:roleName=manager-role`에서 그 규칙을 담을 리소스의 이름을 얻는다.

예제의 [Makefile에 지정된 기본 버전](https://github.com/kubernetes-sigs/kubebuilder/blob/v4.3.1/testdata/project-v4/Makefile#L173-L174)은 controller-tools v0.16.4다. 이 버전의 [pkg/rbac/parser.go에 있는 `GenerateRoles()`](https://github.com/kubernetes-sigs/controller-tools/blob/v0.16.4/pkg/rbac/parser.go#L319-L355)를 보면 네임스페이스를 지정한 규칙은 해당 네임스페이스의 Role에, 지정하지 않은 규칙은 ClusterRole에 담는다.

앞의 Marker 하나만 있다면 `config/rbac/role.yaml`에 생성되는 것은 4절에서 직접 작성했던 `manager-role` ClusterRole이다. Marker의 `groups`, `resources`, `verbs`가 각각 `apiGroups`, `resources`, `verbs`로 옮겨진다. 여기서 `groups`는 권한을 받을 사용자 그룹이 아니라 대상 리소스의 API 그룹이다.

### 그렇다면 계정 이름은 어디서 왔을까?

프로젝트를 처음 만들 때 Kubebuilder가 준비해 둔 [config/rbac/role_binding.yaml](https://github.com/kubernetes-sigs/kubebuilder/blob/v4.3.1/testdata/project-v4/config/rbac/role_binding.yaml)에 답이 있었다. 아래는 해당 파일에서 레이블을 생략한 내용이다.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: manager-rolebinding
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: manager-role
subjects:
  - kind: ServiceAccount
    name: controller-manager
    namespace: system
```

`roleRef.name`이 방금 본 `manager-role`이다. 이 이름을 통해 `controller-gen`이 만든 규칙과 `subjects`에 적힌 계정이 연결된다. 이 연결을 정의하는 Binding은 RBAC Marker에서 생성한 결과물이 아니다.

한 가지 더 확인할 게 있다. 실제로 배포할 때도 계정 이름이 `controller-manager`일까? 이 예제의 [`make deploy`](https://github.com/kubernetes-sigs/kubebuilder/blob/v4.3.1/testdata/project-v4/Makefile#L150-L152)는 여러 YAML을 조합하고 이름 등을 변경하는 도구인 Kustomize로 `config/default`를 빌드한 뒤 그 결과를 `kubectl apply`에 넘긴다.

{% include controller/rbac-generation.html %}

예제 원본에서 `kubectl kustomize config/default`를 실행해 봤다. 아래는 로컬 `kubectl` v1.37.1에 포함된 Kustomize v5.8.1로 출력한 값 중 연결에 필요한 항목만 추린 것이다. 클러스터에 배포한 결과는 아니다.

| 확인한 필드 | 조합 후 값 |
|---|---|
| Deployment의 `spec.template.spec.serviceAccountName` | `project-v4-controller-manager` |
| ClusterRoleBinding의 `subjects[0].name` | `project-v4-controller-manager` |
| ClusterRoleBinding의 `subjects[0].namespace` | `project-v4-system` |
| ClusterRoleBinding의 `roleRef.name` | `project-v4-manager-role` |
| ClusterRole의 `metadata.name` | `project-v4-manager-role` |

이름이 바뀌어도 Controller Pod가 사용할 계정과 Binding에 적힌 계정이 같고, Binding이 가리키는 이름도 ClusterRole의 이름과 같다.

이 프로젝트에서 [`make build`](https://github.com/kubernetes-sigs/kubebuilder/blob/v4.3.1/testdata/project-v4/Makefile#L94-L96)도 `manifests`를 실행한다. 그래서 빌드할 때 권한까지 바뀌는 것처럼 보이지만 이 시점에 바뀐 것은 로컬 파일이다. **Marker에 `create`를 추가하고 Controller 이미지만 교체하면 클러스터에 있던 권한 규칙은 그대로다.** 반대로 실행 중인 Controller가 이미 Pod 생성을 요청하고 있다면 바이너리를 다시 빌드하지 않고도 RBAC 리소스를 변경해 권한을 부여할 수 있다.

## 6. RBAC Authorizer는 어떻게 허용 규칙을 찾을까?

이제 예제 프로젝트의 기본 ClusterRoleBinding 대신 4절의 `manager-role`과 `default/create-pods`만 적용한 상황으로 돌아가 보자. API Server가 읽는 것은 이 두 리소스다. 어떤 도구가 YAML을 만들었는지는 권한 검사에 영향을 주지 않는다.

처음에는 ServiceAccount에서 Role 목록을 찾을 생각이었다. 그런데 계정 이름이 적혀 있는 쪽은 RoleBinding이다. ServiceAccount 안에 자신을 참조하는 Binding 목록이 있는 게 아니다.

실제로 [plugin/pkg/auth/authorizer/rbac/rbac.go의 `RBACAuthorizer.Authorize()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/auth/authorizer/rbac/rbac.go#L63-L82)는 요청자와 **요청 대상 네임스페이스**를 `VisitRulesFor()`에 전달한다. 아래는 [pkg/registry/rbac/validation/rule.go의 `VisitRulesFor()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/registry/rbac/validation/rule.go#L179-L237)와 규칙 검사 부분을 하나로 합친 의사 코드다. 오류 처리와 판단 이유를 기록하는 부분은 생략했다.

```go
func authorize(req Request) Decision {
    if allows(req, listClusterRoleBindings()) {
        return Allow
    }
    if req.Namespace != "" && allows(req, listRoleBindings(req.Namespace)) {
        return Allow
    }
    return NoOpinion
}

func allows(req Request, bindings []Binding) bool {
    for _, binding := range bindings {
        if !matchesSubject(req.User, binding.Subjects) {
            continue
        }
        for _, rule := range resolveRules(binding) {
            if RuleAllows(req, rule) {
                return true
            }
        }
    }
    return false
}
```

{% include controller/rbac-resolution.html %}

이번 요청을 대입해 봤다.

1. **ClusterRoleBinding을 먼저 본다.** 여기서 허용하는 규칙을 찾으면 해당 네임스페이스의 RoleBinding은 가져오지 않아도 된다. 이번에는 기본 ClusterRoleBinding을 사용하지 않았으므로 다음으로 넘어간다.
2. **`default`의 RoleBinding을 찾는다.** 요청자가 속한 `platform`의 Binding은 이 요청에 권한을 줄 수 없다. `default`에서 `create-pods`를 찾는다.
3. **`subjects`를 비교한다.** [`appliesToUser()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/registry/rbac/validation/rule.go#L281-L305)는 여기서 ServiceAccount의 네임스페이스와 이름이 인증된 사용자 이름에 대응하는지 확인한다. `platform/model-controller`가 일치하므로 이제 `roleRef`가 가리키는 `manager-role`을 읽는다.
4. **규칙과 요청을 비교한다.** [`RuleAllows()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/auth/authorizer/rbac/rbac.go#L178-L193)가 검사하는 값은 다음과 같다.

| 검사 항목 | 요청에서 얻은 값 | `manager-role`의 규칙 |
|---|---|---|
| 행위 | `create` | `verbs: ["create"]` |
| API 그룹 | `""` | `apiGroups: [""]` |
| 리소스 | `pods` | `resources: ["pods"]` |
| 이름 | `""` | `resourceNames`를 지정하지 않아 제한 없음 |

모두 일치하므로 RBAC는 `Allow`를 반환한다. `RuleAllows()`에 사용자나 네임스페이스를 비교하는 코드가 없는 이유도 이제 알 수 있다. 이 함수가 호출될 때는 이미 **이 요청자에게 해당 네임스페이스에서 적용할 규칙**을 골라 놓았다.

반대로 Node처럼 네임스페이스가 없는 리소스를 조회할 때는 `req.Namespace`가 비어 있다. 그래서 ClusterRole에 Node 조회 규칙을 넣더라도 RoleBinding으로만 연결하면 해당 요청을 검사할 때 그 Binding을 볼 일이 없다.

## 7. Pod를 만들 때마다 모든 RoleBinding을 읽어도 괜찮을까?

코드를 읽다 보니 오히려 이 부분이 더 궁금해졌다. 계정으로 바로 찾지 않고 Binding부터 순회한다면, 클러스터에 RoleBinding이 수만 개 있을 때는 어떻게 될까?

우선 어떤 Binding이 후보인지는 앞에서 확인했다. 예를 들어 클러스터에 ClusterRoleBinding이 100개, `default`에 RoleBinding이 50개, 나머지 네임스페이스에 RoleBinding이 16,000개 있다고 가정해 보자. 이 요청에서 끝까지 허용 규칙을 찾지 못하더라도 `subjects`를 확인할 Binding은 150개다. 나머지 16,000개는 `default`에 권한을 줄 수 없다.

그런데 `default`의 50개를 찾기 위해 결국 16,050개를 전부 읽어야 하는 건 아닐까?

### 이름을 알 때와 네임스페이스만 알 때

[API Server의 pkg/kubeapiserver/authorizer/config.go에 있는 `Config.New()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/kubeapiserver/authorizer/config.go#L119-L124)를 보면 네 종류의 RBAC 리소스 모두 Informer의 Lister를 사용한다. Informer는 API 리소스의 변경 사항을 반영해 로컬 캐시를 유지하고, Lister는 이 캐시에서 객체를 읽는다. 인가 요청마다 etcd에서 Binding 목록을 다시 읽는 구조가 아니다.

처음에는 `namespace/name`을 키로 쓰는 딕셔너리를 미리 만들어 두면 되겠다고 생각했다. 하지만 Pod 생성 요청에는 `default`만 있고 `create-pods`라는 Binding 이름은 없다. 이름까지 알아야 꺼낼 수 있는 딕셔너리만으로는 `default`에 있는 Binding을 한 번에 찾기 어렵다.

그래서 [client-go v0.31.2의 RoleBinding Informer가 `defaultInformer()`에서 설정하는 인덱스](https://github.com/kubernetes/client-go/blob/v0.31.2/informers/rbac/v1/rolebinding.go#L79-L82)를 살펴봤다. 객체를 보관하는 저장소와 별도로 네임스페이스별로 객체 키를 모아 둔다. 예를 들어 `default`라는 인덱스 값에 `default/create-pods`와 `default/read-logs` 두 키가 연결돼 있다면 그 키로 저장소에서 객체 두 개만 꺼내면 된다. 아래에서는 캐시를 다섯 개의 Binding으로 줄여 봤다.

{% include controller/rbac-index.html %}

[rbac.go의 `ListRoleBindings()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/auth/authorizer/rbac/rbac.go#L207-L225)는 `RoleBindings(namespace).List(labels.Everything())`을 호출한다. 모든 레이블을 허용하더라도 [tools/cache/listers.go의 `ListAllByNamespace()`](https://github.com/kubernetes/client-go/blob/v0.31.2/tools/cache/listers.go#L54-L94)가 먼저 네임스페이스 인덱스로 `default`의 키를 찾는다.

이 인덱스가 `model-controller`에게 권한이 있는지까지 알려 주지는 않는다. `default` 목록을 만든 후에는 여전히 각 Binding의 `subjects`를 비교한다. 허용 규칙을 일찍 찾으면 남은 비교를 생략할 수 있지만, 이미 목록을 만드는 데 든 비용까지 없어지지는 않는다. 네임스페이스로 나눌 수 없는 ClusterRoleBinding은 전체 목록이 후보가 된다.

### 미리 만들어 둔 인덱스는 누가 갱신할까?

Controller가 실행 중인 상태에서 `default/create-pods`를 새로 적용하는 경우를 생각해 보자. API Server가 처음 읽었던 목록만 계속 사용한다면 아무리 기다려도 새 권한을 쓸 수 없다.

이때 사용하는 방식이 **List-Watch**다. 일반적인 [tools/cache/reflector.go의 `Reflector.ListAndWatch()`](https://github.com/kubernetes/client-go/blob/v0.31.2/tools/cache/reflector.go#L340-L407) 경로에서는 먼저 LIST로 초기 목록을 받고, 그 목록의 `resourceVersion`을 기준으로 WATCH를 시작한다. LIST가 끝난 뒤 WATCH가 연결되기 전에 생긴 변경도 서버에 해당 이력이 남아 있다면 이어서 받을 수 있다.

{% include controller/rbac-cache.html %}

예를 들어 초기 목록에 `default/read-logs`만 있었다면 `create-pods`의 추가 이벤트를 처리한 뒤 캐시는 다음과 같이 바뀐다. 실제 로그가 아니라 바뀌는 값만 표현한 예시다.

```diff
 객체 저장소
   default/read-logs   → RoleBinding(read-logs)
+  default/create-pods → RoleBinding(create-pods)

 네임스페이스 인덱스
-  default → {default/read-logs}
+  default → {default/read-logs, default/create-pods}
```

[tools/cache/controller.go의 `processDeltas()`](https://github.com/kubernetes/client-go/blob/v0.31.2/tools/cache/controller.go#L541-L575)가 변경을 처리하면서 캐시에 객체를 추가하거나 갱신하고, [thread_safe_store.go의 `Update()`와 `Delete()`](https://github.com/kubernetes/client-go/blob/v0.31.2/tools/cache/thread_safe_store.go#L224-L253)는 객체와 인덱스를 같은 잠금 안에서 관리한다.

이렇게 변경 사항을 반영하는 작업과 요청마다 권한을 읽는 작업이 분리되어 있다. 덕분에 매번 목록을 새로 받아 분류할 필요는 없지만, Binding 저장이 끝난 시점과 인가에 사용하는 캐시에 반영된 시점 사이에는 차이가 생길 수 있다.

### RoleBinding의 위치만 바꾸면 어떤 결과가 나올까?

이제 `create-pods`를 `default`에서 삭제하고 `platform`에 다시 만들었다고 해보자. 새 Binding을 추가로 만드는 것이 아니라 기존 Binding을 대체한다. 변경이 캐시에 반영된 뒤 같은 요청을 보낸다.

```diff
 kind: RoleBinding
 metadata:
   name: create-pods
-  namespace: default
+  namespace: platform
```

Controller가 사용하는 계정도, `manager-role`의 `pods/create` 규칙도 그대로다. 하지만 `default`의 인덱스에서 `create-pods`를 찾을 수 없다. `subjects`가 일치하는지 확인하는 단계까지도 가지 못한다.

여기서 나는 RBAC가 `Deny`를 반환할 거라고 생각했다. 그런데 [`RBACAuthorizer.Authorize()`의 마지막 줄](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/auth/authorizer/rbac/rbac.go#L120-L127)은 다음과 같았다.

```go
return authorizer.DecisionNoOpinion, reason, nil
```

Kubernetes의 RBAC 규칙은 허용할 행위만 적는다. 여러 Binding으로 받은 권한은 합쳐지고, 한 규칙이 다른 규칙에서 부여한 권한을 취소하지 않는다. 앞에서 기본 ClusterRoleBinding을 남겨 두지 않은 이유도 여기에 있다. 그대로 뒀다면 RoleBinding을 어디로 옮겨도 먼저 ClusterRoleBinding에서 생성 권한을 찾았을 것이다.

{% include controller/rbac-binding.html %}

## 8. Pod를 생성할 권한이 있다면 어떤 Pod든 생성할 수 있을까?

다시 `default`에 RoleBinding을 둔 상태에서 `model-a` 한 개가 요청하는 GPU 수만 바꿔 보자. 아래는 가상의 Pod 명세에서 컨테이너의 리소스 설정만 발췌한 것이다.

```diff
 resources:
   limits:
-    nvidia.com/gpu: 1
+    nvidia.com/gpu: 100
```

두 요청 모두 `platform/model-controller`가 `default`에 보내는 `pods/create` 요청이다. 3절에서 본 `Attributes`에도, 6절의 `RuleAllows()`가 비교한 값에도 GPU 수는 없다. 따라서 두 요청 모두 RBAC에서 `Allow`를 받는다.

그렇다고 두 Pod 명세가 모두 저장된다는 뜻은 아니다. Pod 한 개가 요청할 수 있는 GPU 수를 제한하려면 요청 본문을 읽고 그 값을 정책과 비교하는 단계가 필요하다.

## 9. 마치며

처음에 헷갈렸던 건 `platform`과 `default` 중 어디에서 권한을 찾느냐였다. 이 요청에서 RBAC는 먼저 ClusterRoleBinding을 확인한 다음, 요청 대상인 `default`의 RoleBinding을 찾았다. `platform`은 그 안의 `subjects`가 인증된 계정과 일치하는지 확인할 때 사용했다.

다음 글에서는 인가를 통과한 요청의 본문을 API Server가 어떻게 Pod 객체로 만들고, 저장하기 전에 어떤 검증을 거치는지 살펴보려고 한다.
