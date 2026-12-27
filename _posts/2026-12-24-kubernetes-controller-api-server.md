---
layout: post
category: learning
series: Kubernetes Controller Deep Dive
series_order: 1
css: /assets/css/deep-dive.css
title: "Kubernetes API Server는 어떻게 요청을 처리하는가?"
subtitle: "Kubernetes Controller Deep Dive #01 · API Request Lifecycle"
share-description: "Controller가 보낸 Pod 생성 요청 한 건을 따라 ServiceAccount 인증, RBAC 인가, Admission, 검증, etcd 저장과 응답까지 Kubernetes API Server의 처리 순서를 살펴봅니다."
tags: [kubernetes, controller-runtime, kube-apiserver]
---

## 1. 들어가며

이전 회사에서 AI 모델 서빙 플랫폼을 개발할 때는 사용자가 Custom Resource(CR)에 선언한 설정을 Deployment나 Service에 어떻게 반영할지에 집중했다. 이미 Controller의 기본 구조가 잡혀 있었고, Codex와 Claude를 활용해 기능을 구현하면서 `Reconcile()` 안에서 Kubernetes 객체를 조회하고 수정하는 일에 익숙해졌다.

이직을 준비하면서 프로젝트를 다시 읽어 보니, 정작 `Reconcile()`이 끝난 뒤 누가 상태 변화를 감지하고 이 함수를 다시 호출하는지는 설명하기 어려웠다. 그 과정을 이해하기 위해 우선 내가 작성했던 코드가 Kubernetes와 만나는 지점부터 살펴보기로 했다.

예를 들어 클러스터 안에서 실행되는 Controller가 `default` 네임스페이스에 `model-a`라는 Pod를 만든다고 하자.

```go
if err := r.Create(ctx, pod); err != nil {
    return ctrl.Result{}, err
}
```

**`r.Create(ctx, pod)`를 호출하면 API Server는 이 요청을 어떻게 처리할까?** 이번 글에서는 Controller가 HTTPS 요청을 보내는 순간부터 API Server가 Pod를 etcd에 저장하고 생성 결과를 돌려주기까지 한 건의 요청을 따라가 본다.

> Kubernetes v1.31.2와 controller-runtime v0.19.1을 기준으로 설명한다. 예제 코드와 요청·응답은 처리 흐름을 보여주기 위해 구성했으며 실제 운영 기록은 아니다.

### Pod 생성 요청의 전체 흐름

Controller는 **HTTPS로 요청을 보내면서 ServiceAccount 토큰을 제시**한다. API Server는 요청자의 신원과 권한을 확인한 뒤 본문을 Pod 객체로 바꾼다. 이때부터는 객체에 설정을 추가하고, 변경된 명세와 정책을 검사한다. 검사를 통과하면 저장 계층을 통해 etcd에 쓰고 그 결과를 Controller에 돌려준다.

{% include controller/pod-request.html %}

이제 그림 맨 위에서 출발해 각 단계가 **무엇을 입력으로 받아 다음 단계에 무엇을 넘기는지** 살펴보자.

## 2. HTTPS 요청에서 사용자와 권한을 확인하기까지

### Controller → API Server: 어떤 정보를 보내는가?

예제 Controller는 `platform` 네임스페이스의 `model-controller` ServiceAccount로 실행된다. 생성할 Pod의 이름은 `model-a`이고 컨테이너는 하나다. 클라이언트가 보낼 요청을 HTTP와 JSON으로 표현하면 다음과 같다.

```http
POST /api/v1/namespaces/default/pods HTTP/1.1
Host: kubernetes.default.svc
Authorization: Bearer <ServiceAccount 토큰>
Content-Type: application/json

{
  "apiVersion": "v1",
  "kind": "Pod",
  "metadata": {"name": "model-a"},
  "spec": {
    "containers": [
      {"name": "inference", "image": "registry.example.com/model:v1"}
    ]
  }
}
```

요청을 세 부분으로 나눠 보면 처리 순서가 보인다. **헤더**에는 요청자의 토큰이, **메서드와 경로**에는 수행할 작업이, **본문**에는 만들고 싶은 Pod의 명세가 들어 있다.

[클러스터 내부에서 API에 접근하는 클라이언트](https://kubernetes.io/docs/tasks/run-application/access-api-from-pod/)는 일반적으로 클러스터 CA를 이용해 TLS 연결 상대가 신뢰하는 API Server인지 확인한다. HTTP 헤더와 본문은 이 연결 안에서 암호화돼 전송된다. ServiceAccount 토큰은 TLS 연결을 맺는 데 쓰는 값이 아니다. 연결을 재사용하더라도 각 HTTP 요청의 `Authorization` 헤더에 실려 간다.

### Authentication: 토큰을 보낸 주체는 누구인가?

[인증 단계](https://kubernetes.io/docs/reference/access-authn-authz/authentication/)에서 API Server는 Bearer 토큰을 검증한다. 이 예시처럼 유효한 ServiceAccount 토큰이면 다음과 같은 사용자 이름과 그룹 정보를 얻는다.

```yaml
username: system:serviceaccount:platform:model-controller
groups:
  - system:serviceaccounts
  - system:serviceaccounts:platform
  - system:authenticated
```

이 정보는 이후 단계에서 사용할 수 있도록 요청의 컨텍스트에 담긴다. 유효하지 않은 토큰을 제시해 인증에 실패하면 `401 Unauthorized`가 반환된다. 토큰을 검증한 것만으로는 아직 Pod를 만들 수 없다.

### Authorization: 이 주체가 이곳에 Pod를 만들어도 되는가?

[인가 단계](https://kubernetes.io/docs/reference/access-authn-authz/authorization/)에서는 방금 확인한 신원에 요청 메서드와 경로에서 추출한 정보를 더한다.

| 판단에 필요한 정보 | 이 요청의 값 | 어디서 왔나? |
|---|---|---|
| 요청 주체 | `platform`의 `model-controller` | 인증 결과 |
| 작업 | `create` | 컬렉션에 대한 `POST` |
| API 그룹과 리소스 | Core 그룹의 `pods` | `/api/v1/…/pods` |
| 대상 네임스페이스 | `default` | `/namespaces/default/` |

요청을 보내는 Controller와 새 Pod는 서로 다른 네임스페이스에 있다. 따라서 RBAC으로 접근을 제어한다면 이 계정에 **`default` 네임스페이스에서 Pod를 생성할 권한**이 있는지 확인해야 한다. `platform`에서만 생성할 수 있거나 `default`에서 조회만 가능하다면 다른 허용 규칙이 없는 한 `403 Forbidden`으로 끝난다. 아직 이미지가 무엇인지는 검사하지도 않았다.

실제 구현에서 한 가지 재미있는 점은 `pkg/server/config.go`의 [`DefaultBuildHandlerChain()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/server/config.go#L998-L1033)에 인가 필터가 인증 필터보다 먼저 등장한다는 것이다. 다른 필터와 함수 인자를 생략하고 구조만 남기면 다음과 같다.

```go
// 핸들러를 조립하는 순서를 보여주는 의사 코드
handler := apiHandler
handler = WithAuthorization(handler)
handler = WithAuthentication(handler)

// 요청이 들어오는 순서: WithAuthentication(WithAuthorization(apiHandler))
```

마지막에 추가한 인증 필터가 가장 바깥에 있다. 그래서 요청은 인증을 먼저 거치고, 인가 필터는 앞에서 확인한 신원을 사용할 수 있다.

## 3. 생성 권한을 통과한 뒤 Pod 명세는 어떻게 바뀔까?

이제 같은 계정에 Pod 생성 권한이 있다고 하자. 다음으로 API Server가 처리할 대상은 요청 본문이다. 처음 보낸 JSON에는 `serviceAccountName`이 없었는데, 생성 응답에는 이 필드가 나타날 수 있다. 누가 그 값을 넣었을까?

### Decoding: HTTP 본문을 Pod 객체로 바꾼다

Pod 생성 핸들러는 요청 본문을 디코딩하고 필요한 기본값 적용과 버전 변환을 수행한다. 예를 들어 `spec.containers`에 배열 대신 문자열 하나를 보냈다면 Pod 객체로 해석할 수 없다. 이 경우에는 뒤에 있는 Admission 플러그인이 잘못된 타입을 고쳐 줄 기회도 없다.

### Mutating Admission: 저장하기 전에 객체를 바꿀 수 있다

이제 API Server가 처리하는 대상은 JSON 바이트가 아니라 Pod 객체다. 변경 단계에서는 활성화된 Admission 플러그인이 필드를 추가하거나 수정할 수 있고, 요청을 거부할 수도 있다.

대표적인 예가 내장 ServiceAccount 플러그인이다. `plugin/pkg/admission/serviceaccount/admission.go`의 [`Admit()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/admission/serviceaccount/admission.go#L138-L176)은 Pod에 실행 계정이 지정되지 않았을 때 기본 계정을 설정한다. 처음 보낸 객체와 비교하면 다음과 같다. 다른 변경은 생략했다.

```diff
 spec:
+  serviceAccountName: default
   containers:
     - name: inference
       image: registry.example.com/model:v1
```

이름이 비슷해서 헷갈리기 쉽지만 여기서 두 ServiceAccount가 하는 일은 다르다.

- **요청을 보낸 계정**은 `platform/model-controller`다. 앞서 API Server가 토큰을 검증해서 확인했다.
- **새 Pod가 사용할 계정**은 `default/default`다. 새 Pod가 속한 네임스페이스의 기본 계정이다.

Controller에 부여한 Pod 생성 권한이 새 Pod에 그대로 넘어가는 것은 아니다. 이 예시는 API Server에 내장된 플러그인만으로 동작한다. Istio의 자동 Sidecar 주입처럼 [외부 Webhook](https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/)에 변경을 맡기는 것도 가능하다.

### Resource Validation: 변경된 객체가 유효한 Pod인가?

디코딩이 성공했다고 해서 유효한 Pod인 것은 아니다. 예를 들어 컨테이너 두 개의 이름을 모두 `inference`라고 지정해도 두 이름은 문자열이므로 타입에는 문제가 없다. 하지만 같은 Pod 안에서 컨테이너 이름은 중복될 수 없다. 이런 리소스 자체의 규칙을 위반하면 `422 Unprocessable Entity`와 함께 잘못된 필드에 대한 정보가 반환될 수 있다.

### Validating Admission: 이 클러스터에서 허용하는 Pod인가?

이번에는 컨테이너 이름도 정상이고 명세도 유효하다. 다만 클러스터에 `registry.example.com`의 이미지만 허용하는 검증 Webhook이 있다고 가정하자. 요청 본문에서 이미지 주소만 바꿔 보자.

```diff
- image: registry.example.com/model:v1
+ image: other.example.com/model:v1
```

같은 계정으로 같은 경로에 보낸 요청이라 인증과 인가 결과는 그대로다. 하지만 검증 Webhook이 변경된 객체를 검사해 요청을 거부할 수 있다. 이 단계는 객체를 다시 수정하지 않는다. 변경 단계에서 Sidecar가 추가됐다면 검증 정책은 그 컨테이너까지 포함한 명세를 볼 수 있다.

앞의 그림에서 ‘권한 없음’과 ‘정책 위반’은 모두 `403 Forbidden`을 반환하는 예시다. 인가 단계에서는 **이 계정이 Pod를 만들 수 있는지**를, 검증 Webhook에서는 **이 이미지로 만든 Pod를 허용할지**를 판단했다. 후자라면 계정에 더 많은 RBAC 권한을 줘도 이미지 정책은 바뀌지 않는다.

실제 호출 순서는 Kubernetes v1.31.2의 `staging/src/k8s.io/apiserver/pkg/` 아래 두 파일을 이어서 보면 확인할 수 있다.

| 파일과 함수 | 확인할 호출 |
|---|---|
| [`endpoints/handlers/create.go` · `createHandler()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/endpoints/handlers/create.go#L120-L215) | `decoder.Decode()`로 객체를 만들고 `mutatingAdmission.Admit()`을 호출한다. |
| [`registry/generic/registry/store.go` · `Store.create()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go#L470-L510) | `rest.BeforeCreate()`에서 리소스별 검증을 거친 뒤 `createValidation()` 콜백을 실행하고 `Storage.Create()`를 호출한다. |

## 4. API Server는 언제 etcd에 쓰고 무엇을 반환할까?

### Storage → etcd: 처음 보낸 JSON이 그대로 저장될까?

원래 요청처럼 허용된 이미지를 사용해 모든 검사를 통과했다고 하자. 처음 보낸 JSON에는 `serviceAccountName`이 없었지만, 지금 API Server가 들고 있는 Pod에는 `serviceAccountName: default`가 들어 있다. **저장 대상은 Admission과 검증을 마친 Pod 객체다.**

분산 Key-Value 저장소인 etcd에 이 객체를 기록하려면 키와 값이 필요하다. API Server는 리소스 종류와 네임스페이스, 이름을 바탕으로 `default/model-a` Pod의 저장 키를 정한다. [저장 계층의 `Create()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go#L194-L252)는 Pod 객체를 저장 형식으로 인코딩해 etcd에 쓰기를 요청한다.

Controller나 `kubectl`이 etcd에 직접 쓰지 않고 API Server를 거치면, 어느 클라이언트가 요청하더라도 저장 전에 같은 정책을 적용할 수 있다. 클라이언트가 etcd의 저장 형식을 알 필요도 없다.

{% include controller/api-architecture.html %}

### API Server → Controller: 저장한 결과를 응답한다

정상적으로 저장하면 [생성 핸들러](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/endpoints/handlers/create.go#L216-L237)가 `201 Created`와 함께 생성된 객체를 반환한다. 처음 보낸 요청과 비교하기 위해 응답의 일부만 남겼다. UID와 버전은 예시 값이다.

```http
HTTP/1.1 201 Created
Content-Type: application/json

{
  "metadata": {
    "name": "model-a",
    "namespace": "default",
    "uid": "74ab7e69-0cc1-423e-87c0-b08028c61234",
    "resourceVersion": "105"
  },
  "spec": {"serviceAccountName": "default"}
}
```

요청에 없던 실행 계정과 객체 식별 정보가 보인다. 이 응답으로 알 수 있는 것은 **Pod 객체가 생성됐다는 사실**이다. 아직 노드가 정해지지 않았거나 컨테이너가 모델을 불러오는 중일 수 있다. 그래서 모델 서빙 Controller에서 `Create()`가 성공했다는 이유만으로 사용자에게 ‘추론 준비 완료’라고 표시할 수는 없다.

### 조회할 때도 같은 단계를 거칠까?

이제 Controller가 방금 만든 Pod를 API Server에서 직접 조회한다고 하자. 같은 계정이라도 `create`와 `get`은 별도 권한이다. [일반적인 읽기 요청에는 Admission이 적용되지 않는다.](https://kubernetes.io/docs/reference/access-authn-authz/admission-controllers/)

| 요청 | 인증·인가 이후 경로 |
|---|---|
| `POST …/pods` | 본문 해석 → 객체 변경 → 명세와 정책 검증 → etcd에 저장 → 생성 객체 반환 |
| `GET …/pods/model-a` | 읽기 조건을 충족하는 데이터 조회 → 객체 반환 |
| `GET …/pods?watch=true` | `watch` 권한 확인 후 요청 조건에 맞는 변경 이벤트 스트림 전달 |

조회할 때마다 etcd에 직접 읽기 요청을 보내는 것도 아니다. 예를 들어 Kubernetes v1.31.2의 [`storage/cacher/cacher.go` · `Cacher.Get()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/storage/cacher/cacher.go#L695-L719)은 `resourceVersion`을 생략한 단건 GET을 하위 저장소로 넘긴다. `resourceVersion=0`이면 준비된 Watch Cache에서 응답할 수 있다.

> **`resourceVersion=0`은 최신 상태를 요구하지 않는다.** 단건 GET에서 `"0"`은 [Any](https://kubernetes.io/docs/reference/using-api/api-concepts/#resource-versions)다. 서버가 가진 상태가 조금 오래됐더라도 사용할 수 있다는 뜻이다. 리비전 0 시점의 데이터를 요청하거나 캐시 사용을 강제하는 옵션이 아니다. 생략한 일반 GET은 Most Recent를 요구한다.

API Server가 캐시에서 응답해도 인가를 건너뛰지 않는다. 반면 Controller의 로컬 캐시에서 끝난 `Get()`이라면 이번에는 HTTP 요청 자체가 없었다.

그렇다면 로컬 캐시에는 어떻게 Pod 정보가 들어왔을까? 일반적으로 Controller는 먼저 현재 Pod 목록을 조회하고(**List**), 이후 Pod가 추가·수정·삭제될 때마다 변경 사항을 전달받아(**Watch**) 캐시를 갱신한다. 이 방식을 **List-Watch**라고 한다. API Server는 목록을 조회하는 요청과 변경 사항을 구독하는 요청의 권한을 각각 확인한다.

## 5. 마무리

이번 글에서는 Pod 생성 요청 한 건을 따라가며 Kubernetes API Server의 전체 요청 처리 흐름을 살펴봤다. 다음 글부터는 인증과 인가, Admission과 객체 검증, etcd에 데이터를 저장하는 과정을 순서대로 더 깊이 살펴보려고 한다.
