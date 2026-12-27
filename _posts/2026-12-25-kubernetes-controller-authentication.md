---
layout: post
category: learning
series: Kubernetes Controller Deep Dive
series_order: 2
css: /assets/css/deep-dive.css
title: "Kubernetes Controller와 API Server는 어떻게 서로를 인증하는가?"
subtitle: "Kubernetes Controller Deep Dive #02 · Authentication"
share-description: "Controller가 TLS 인증서로 API Server를 확인하고, API Server가 ServiceAccount 토큰을 검증해 Pod 생성 요청의 주체를 식별하는 과정을 따라갑니다."
tags: [kubernetes, controller-runtime, client-go, ServiceAccount]
---

## 1. 들어가며

[이전 글]({% post_url 2026-12-24-kubernetes-controller-api-server %})에서는 `Reconcile()`에서 Pod 생성을 요청하면 API Server가 어떤 과정을 거쳐 Pod를 저장하고 응답하는지 살펴봤다.

```go
err := r.Create(ctx, pod)
```

이 한 줄에는 API Server의 주소도, 요청을 보내는 Controller의 계정도 보이지 않는다. Controller는 연결한 상대가 내가 요청을 보내려던 API Server라는 걸 어떻게 확인할까? 반대로 API Server는 이 요청을 어느 계정의 요청으로 처리해야 하는지 어떻게 알까?

이번에도 `platform` 네임스페이스의 Controller가 `default`에 `model-a` Pod를 만드는 요청을 따라가 봤다. **양쪽이 상대를 확인하는 데 사용하는 정보가 다르다.** Controller는 TLS 연결을 맺을 때 서버 인증서를 검증하고, API Server는 HTTP 요청에 담긴 ServiceAccount 토큰을 검증한다. 양쪽 모두 인증서를 제시하는 mTLS와는 다른 방식이다.

먼저 Controller가 어느 서버에 연결할지부터 알아야 한다. 나는 배포할 때 API Server 주소를 환경변수로 넣어 준 기억이 없었다. 같은 Controller 이미지를 두 클러스터에 배포하면 각각 어디로 요청을 보낼지 어떻게 알까?

> Kubernetes v1.31.2, controller-runtime v0.19.1, client-go v0.31.2의 구현을 기준으로 한다. 주소와 요청은 설명용 예시이며, 클러스터 내부에서는 기본 토큰 자동 마운트를 사용하는 경우를 가정했다.

## 2. Controller는 API Server의 주소를 어떻게 알아낼까?

### 같은 코드가 다른 클러스터에 연결되는 이유

`r.Create()`를 호출할 때는 이미 Kubernetes Client가 준비돼 있다. 이 Client에 연결 설정이 전달되는 부분만 남기면 다음과 같다. 오류 처리와 다른 설정은 생략했다.

```go
cfg := ctrl.GetConfigOrDie()
mgr, err := ctrl.NewManager(cfg, ctrl.Options{Scheme: scheme})
r := &ModelReconciler{Client: mgr.GetClient()}
```

내가 `r.Create()`로 사용하던 Client는 controller-runtime의 Manager가 제공한다. 그런데 연결 설정인 `rest.Config`의 정의를 따라가면 다른 저장소인 [client-go](https://github.com/kubernetes/client-go/tree/v0.31.2)가 나온다. client-go는 Go 프로그램에서 Kubernetes API를 사용할 수 있도록 Kubernetes 프로젝트가 제공하는 [공식 클라이언트 라이브러리](https://kubernetes.io/docs/reference/using-api/client-libraries/)다.

이 예제에서 controller-runtime의 `GetConfigOrDie()`는 어떤 설정을 읽을지 결정하고, client-go는 그 설정으로 API Server와 통신할 HTTP 클라이언트를 구성한다. 그러니 주소를 찾으려면 먼저 `GetConfigOrDie()`를 따라가면 된다.

처음에는 로컬이면 kubeconfig, 클러스터 내부라면 Pod 안에서 kubeconfig를 찾아 읽을 거라고 생각했다. 그런데 controller-runtime의 [pkg/client/config/config.go에서 `loadConfig()`](https://github.com/kubernetes-sigs/controller-runtime/blob/v0.19.1/pkg/client/config/config.go#L116-L156)를 보니 **실행 위치를 판별하는 대신 어떤 설정이 주어졌는지 확인한다.**

{% include controller/client-config.html %}

이번 Controller처럼 `--kubeconfig`도 `KUBECONFIG`도 지정하지 않았다면 두 번 모두 ‘아니요’를 따라간다. 여기서 바로 `$HOME/.kube/config`를 읽지 않고 `InClusterConfig()`를 먼저 시도한다. Pod 안에서 이 호출이 성공하면 kubeconfig 파일은 아예 필요 없다.

똑같이 두 설정을 생략한 채 노트북에서 실행하면 어떻게 될까? 보통은 클러스터 내부 설정을 만드는 데 필요한 환경변수와 파일이 없어 `InClusterConfig()`가 실패한다. 이때 비로소 기본 경로인 `$HOME/.kube/config`를 찾는다.

로컬에서 쓰는 [kubeconfig](https://kubernetes.io/docs/concepts/configuration/organize-cluster-access-kubeconfig/)의 `current-context`는 기본으로 사용할 설정 묶음을 고른다. 예를 들어 `dev`라는 context가 `cluster-a`와 `developer`를 가리킨다면 `clusters`에서 `cluster-a`의 서버 주소와 CA 정보를, `users`에서 `developer`의 인증 방법을 찾는다. Pod 안에서도 별도 kubeconfig를 명시하면 다른 클러스터에 접속할 수 있다.

### 내가 넣지 않은 환경변수는 누가 넣었을까?

이번 예제처럼 별도 설정 없이 배포한 경우에는 client-go의 [rest/config.go에서 `InClusterConfig()`](https://github.com/kubernetes/client-go/blob/v0.31.2/rest/config.go#L511-L543)가 실행된다. 다음은 실제 코드에서 주소를 읽는 부분이다.

```go
host, port := os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT")
```

환경변수를 사용하고 있었다. 다만 내가 Deployment에 작성한 게 아니었다. 각 노드에서 Pod의 실행을 담당하는 kubelet이 컨테이너의 환경변수를 구성할 때 `default` 네임스페이스에 있는 `kubernetes` Service의 접속 정보를 넣어 준다. 이 Service는 클러스터 안에서 API Server에 접근하기 위한 진입점이다. 구현은 Kubernetes의 [pkg/kubelet/kubelet_pods.go에서 `makeEnvironmentVariables()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/kubelet/kubelet_pods.go#L696-L730)로 따라갈 수 있다.

| 같은 이미지로 실행한 Controller | 클러스터 A | 클러스터 B |
|---|---|---|
| `KUBERNETES_SERVICE_HOST` | `10.96.0.1` | `10.43.0.1` |
| `KUBERNETES_SERVICE_PORT` | `443` | `443` |
| `rest.Config.Host` | `https://10.96.0.1:443` | `https://10.43.0.1:443` |

이전 글에서는 요청을 설명할 때 `kubernetes.default.svc`라는 Service DNS 이름으로 표현했다. 위 구현은 DNS 이름을 조회하지 않고 환경변수의 IP와 포트를 조합한다. 두 클러스터가 같은 Service IP 대역을 써서 주소가 같아도 각 클러스터의 네트워크에서 자기 Service로 연결된다. IP가 전 세계에서 유일한 클러스터 식별자인 것은 아니다.

그런데 `InClusterConfig()`는 주소만 만들지 않는다. `/var/run/secrets/kubernetes.io/serviceaccount/` 아래에서 `ca.crt`와 `token`도 읽는다. 주소까지 알았는데 왜 파일이 두 개나 더 필요할까?

## 3. Controller는 어떻게 API Server를 신뢰할까?

처음에는 토큰으로 API Server의 신원도 확인하는 줄 알았다. 그런데 순서를 생각해 보니 반대였다. 누구에게 보내는지도 확인하지 않고 내 토큰부터 건넬 수는 없다. 먼저 Controller가 `https://10.96.0.1:443`에 새로 연결하는 과정을 살펴보자.

### Controller의 `ca.crt`와 API Server의 인증서는 어떻게 다를까?

처음에는 양쪽에 같은 인증서가 있어서 두 파일을 비교하는 줄 알았다. 그런데 **Controller가 미리 가지고 있는 건 인증기관(CA)의 인증서이고, 연결할 때 받는 건 API Server의 인증서**다. 왜 다른 파일이 필요한지 이해하려면 각 파일에 무엇이 들어 있는지부터 알아야 한다.

전자서명에는 한 쌍의 키가 쓰인다. 서명하는 쪽은 자신만 보관하는 **개인키**로 특정 데이터에 서명한다. 검증하는 쪽은 **공개키**로 그 데이터에 대한 서명이 맞는지 확인한다. 여기서는 CA와 API Server가 각각 자기 키 쌍을 가진다.

{% include controller/certificate.html %}

서버 인증서를 발급할 때 CA는 서버의 공개키뿐 아니라 그 키를 사용할 수 있는 이름과 IP, 유효기간 등을 묶어 서명한다. 그래서 누군가 인증서에 적힌 IP는 그대로 두고 공개키만 자신의 것으로 바꾸면 CA의 서명이 더 이상 맞지 않는다. 발급자 이름을 `클러스터 CA`로 써넣는 것만으로도 검증을 통과할 수 없다.

### 첫 번째 검증: 이 주소에 사용할 공개키가 맞을까?

HTTP 요청을 보내기 전에 양쪽이 통신에 사용할 설정과 키를 정하고 상대를 인증하는 과정을 TLS 핸드셰이크라고 한다. TLS 1.3에서 인증서로 새 연결을 맺을 때 API Server는 [`Certificate`](https://www.rfc-editor.org/rfc/rfc8446#section-4.4.2) 메시지로 서버 인증서와 필요한 중간 인증서를 보낸다.

Controller는 미리 제공받은 `ca.crt`를 신뢰의 기준으로 삼는다. 서버가 보낸 인증서와 `ca.crt`가 같은 파일인지 비교하는 게 아니다.

- **누가 보증했나?** 인증서의 서명을 검증해 신뢰하는 CA까지 이어지는지 확인한다. 서명된 내용이 바뀌었다면 검증을 통과하지 못한다. 유효기간과 서버 인증에 사용할 수 있는 인증서인지도 확인한다.
- **접속한 주소가 맞나?** 인증서에는 사용할 수 있는 이름과 IP 목록인 SAN(Subject Alternative Name)이 있다. 이번에는 IP로 접속했으므로 IP 항목에 `10.96.0.1`이 있어야 한다. 같은 CA가 발급한 다른 서비스의 인증서로는 부족하다.

여기까지 이해하고 나니 오히려 의문이 생겼다. 인증서와 공개키는 누구나 볼 수 있다. 다른 서버가 API Server의 인증서를 그대로 복사해 보여 줘도 이 두 검사는 통과할 수 있지 않을까?

그렇다. **인증서를 그대로 복사했다면 CA의 서명도 여전히 유효하다.** 여기까지 확인한 건 이 주소에 사용할 수 있는 공개키다. 그 키에 대응하는 개인키를 지금 상대방이 가지고 있는지는 아직 확인하지 못했다.

### 두 번째 검증: 서버의 서명도 인증서에 미리 넣어 두면 안 될까?

처음에는 CA의 서명 옆에 서버도 미리 서명해 놓으면 한 번에 검증할 수 있지 않을까 생각했다. 하지만 그렇게 하면 **서버의 서명까지 함께 복사**할 수 있다. 과거에 누군가 이 문서에 서명했다는 사실과 지금 내 앞의 상대가 서명할 수 있다는 사실은 다르다.

대신 내가 즉석에서 `827391`이라는 확인 번호를 주고 서명을 요청한다고 생각해 보자. 다음에 `193852`를 주면 이전 서명으로는 검증을 통과할 수 없다. 이렇게 매번 새로운 과제를 주고 응답을 확인하는 방식을 Challenge-Response라고 한다.

이 비유에서 확인 번호에 해당하는 게 이번 연결에서만 쓰는 데이터다. 다만 TLS 1.3에서는 클라이언트가 보낸 난수 하나에만 서명하지 않는다. 양쪽이 주고받은 난수, 키 교환 정보, 선택한 설정, 서버 인증서까지 이번 연결의 대화 기록을 사용한다. 이 기록의 해시를 Transcript Hash라고 한다.

서버는 이 해시와 TLS가 정한 문맥 정보 등으로 서명할 데이터를 구성하고, 개인키로 만든 서명을 [`CertificateVerify`](https://www.rfc-editor.org/rfc/rfc8446#section-4.4.3)에 담아 보낸다. Controller도 같은 대화를 나눴으므로 검증할 데이터를 직접 구성할 수 있다.

```text
API Server   Sign(서버 개인키, 이번 연결의 서명 대상) → 서명
Controller   Verify(서버 공개키, 같은 서명 대상, 서명) → 성공 또는 실패
```

위는 입력과 출력을 보여 주는 의사 코드다. 처음에는 공개키로 서명을 풀어 내가 보낸 값을 꺼내는 줄 알았다. 실제로는 **이미 알고 있는 데이터에 대한 서명이 맞는지** 검증한다. 연결마다 기록이 달라지므로 지난번 서명을 그대로 제시할 수 없다.

{% include controller/server-proof.html %}

인증서만 복사한 서버가 막히는 곳은 그림의 **② `CertificateVerify`**다. `apiserver.crt` 안에 있는 건 공개키라서, `apiserver.key` 없이 이번 연결에 필요한 서명을 만들 수는 없다.

정상 경로에서는 양쪽이 `Finished` 메시지까지 검증해 핸드셰이크를 마친다. 그제야 Controller는 처음에 읽어 둔 `token`을 HTTP 헤더에 담아 Pod 생성 요청과 함께 보낼 수 있다.

## 4. 그런데 왜 Controller에도 인증이 필요할까?

워크로드끼리 통신하는 코드를 작성할 때는 요청자가 누구인지까지 의식하지 않는 경우가 많았다. 앞에서 TLS로 상대방까지 확인했는데 왜 또 인증이 필요한 걸까? 주어를 붙여 보니 차이가 보였다. 지금까지는 **Controller가 API Server를 확인**했다. 이제는 **API Server가 요청자를 구분**해야 한다.

`platform`에 있는 Controller와 `default`에 있는 모델 서빙 Pod가 모두 API Server에 연결할 수 있다고 하자. 둘 다 똑같이 `POST /api/v1/namespaces/default/pods`를 보내면 메서드와 경로만으로는 누가 보냈는지 알 수 없다. 모델 서빙 Pod도 정상적으로 배포된 워크로드다. 그렇다고 다른 Pod를 만들 권한까지 줘야 하는 건 아니다.

### 사번을 말하는 것, 사원증을 확인하는 것, 문을 열어 주는 것

회사 서버실에 들어가려고 출입구에 섰다고 생각해 보자. 사원증을 한 번 찍으면 문이 열리니 한 가지 검사처럼 보이지만, 실제로는 서로 다른 세 질문에 답해야 한다.

1. **식별(Identification) — 누구라고 하는가?** “개발팀 이수영입니다. 사번은 12345입니다.” 이제 어느 사원의 정보를 찾아야 하는지는 안다. 하지만 사번을 아는 사람이라면 누구나 이렇게 말할 수 있다.
2. **인증(Authentication) — 그 신원을 인정할 근거가 있는가?** 회사가 발급한 사원증인지, 유효기간이 남아 있는지, 사진이 앞에 선 사람과 일치하는지 확인한다. 이 절차를 통과하면 사번 12345인 직원이 맞다고 판단할 수 있다. 아직 서버실 문을 열어 주지는 않았다.
3. **인가(Authorization) — 이 사람이 이 문을 통과해도 되는가?** 확인한 사번으로 서버실 출입 권한을 조회한다. 같은 사원증으로 사무실 문은 열려도 서버실 문은 열리지 않을 수 있다. 이 경우 신원 확인에는 성공했지만 서버실 출입은 허용되지 않았다.

### Pod 생성 요청에서는 무엇이 사번이고 무엇이 사원증일까?

Controller가 제시한 토큰에는 `platform` 네임스페이스의 `model-controller`라는 계정 이름이 들어 있다. **이름을 읽는 것과 그 이름을 믿을 근거를 확인하는 것은 다르다.** 이름만 읽고 권한을 부여하면 다른 계정의 이름을 적어 넣은 요청도 구분할 수 없다. API Server는 토큰의 발급자와 서명, 유효기간 등을 검증한 뒤에야 그 계정의 요청으로 받아들인다.

{% include controller/authentication.html %}

여기서 식별과 인증을 나눈 건 두 개념의 차이를 보기 위해서다. API Server가 식별용 요청을 따로 받거나 `Identification`이라는 필터를 먼저 실행한다는 뜻은 아니다. 이 예제에서는 토큰 하나에 계정을 가리키는 정보와 그 주장을 검증할 근거가 함께 담긴다.

이제 API Server는 똑같은 Pod 생성 요청이라도 확인된 계정에 따라 다른 결정을 내릴 수 있다. 예를 들어 Controller 계정에만 생성 권한을 줬다면 두 요청이 모두 인증에 성공해도 모델 서빙 계정의 요청은 인가에서 거부된다. **인증의 결과는 ‘Pod 생성 허용’이 아니라 다음 단계에서 사용할 사용자 정보다.** 이 정보는 [감사 로그](https://kubernetes.io/docs/tasks/debug/debug-cluster/audit/)에 어느 계정으로 요청했는지 남길 때도 쓰인다.

## 5. Kubernetes는 Controller에 어떻게 신원을 부여할까?

### 회사가 관리하는 사원 정보와 내가 들고 다니는 사원증은 다르다

사원증을 잃어버려 다시 발급받는다고 입사 절차를 다시 밟지는 않는다. 인사 시스템에 등록된 내 사번과 소속은 그대로고, 출입할 때 제시하는 카드만 바뀐다. Kubernetes에서도 **등록된 계정과 요청할 때 제시하는 증표**를 나눠 생각하니 이해하기 쉬웠다.

Kubernetes는 [일반 사용자와 ServiceAccount](https://kubernetes.io/docs/reference/access-authn-authz/authentication/)를 구분한다. 일반 사용자는 Kubernetes에 `User` 객체를 만드는 대신 외부 인증 제공자가 발급한 토큰이나 클라이언트 인증서 등으로 신원을 확인한다. 반면 워크로드에서 흔히 쓰는 ServiceAccount는 네임스페이스 안에 생성하는 API 리소스다. API Server가 사람인지 프로그램인지 추측하는 것은 아니다. 어떤 인증 정보를 제시했는지가 중요하다.

인사 시스템의 사원 정보에 해당하는 것이 **ServiceAccount**, 발급받은 사원증에 해당하는 것이 **ServiceAccount 토큰**이다. 다만 사진까지 대조한 예시와 달리 Bearer 토큰은 유효한 토큰을 제시할 수 있는 쪽이 사용할 수 있다. API Server가 실제로 어느 프로그램이 그 토큰을 들고 있는지까지 확인한 것은 아니다.

이번에는 `model-a`가 아니라 **그 Pod를 만들 Controller 자신의 Pod**를 보자. Controller의 Deployment에서 관련 필드만 남긴 예시다.

```yaml
metadata:
  namespace: platform
spec:
  template:
    spec:
      serviceAccountName: model-controller
```

배포할 때 `platform`에 `model-controller`라는 ServiceAccount를 만들고 Pod 템플릿에서 그 이름을 지정했다. 여기 적은 것은 사용할 계정의 이름뿐이다. 토큰 값은 어디에도 적지 않았다.

| 구분 | 예제에서의 값 |
|---|---|
| Controller Pod가 사용할 계정 | `platform/model-controller` |
| 인증 결과의 사용자 이름 | `system:serviceaccount:platform:model-controller` |
| 생성 요청의 대상 | `default/model-a` |

사용자 이름의 `platform`은 요청 대상이 아니라 **계정이 속한 네임스페이스**다.

### `serviceAccountName`을 쓰지 않으면 누가 `default`를 넣을까?

1편에서 `model-a`를 생성할 때도 이 필드를 생략했는데 저장된 Pod에는 `serviceAccountName: default`가 있었다. 여기에는 이름이 비슷한 두 컴포넌트가 관여한다.

1. **계정을 만드는 쪽**은 kube-controller-manager의 ServiceAccount Controller다. 활성 네임스페이스마다 [`default` 계정](https://kubernetes.io/docs/concepts/security/service-accounts/#default-service-accounts)이 없으면 생성한다. Kubernetes의 [pkg/controller/serviceaccount/serviceaccounts_controller.go에서 `syncNamespace()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/controller/serviceaccount/serviceaccounts_controller.go#L182-L222)가 이 일을 한다.
2. **Pod에 계정 이름을 넣는 쪽**은 API Server의 ServiceAccount Admission 플러그인이다. [plugin/pkg/admission/serviceaccount/admission.go의 `Admit()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/admission/serviceaccount/admission.go#L154-L166)은 Pod 생성 시 계정 이름이 비어 있으면 `default`를 넣고 해당 네임스페이스에서 계정을 조회한다. 존재하지 않는 이름을 직접 지정하면 `default`로 대체하지 않고 거부한다.

따라서 Controller Pod에서도 이름을 생략하면 `platform/default`를 쓴다. `model-a`가 사용하는 `default/default`와는 이름만 같고 서로 다른 계정이다. 이때 바뀌는 것은 생성 요청을 받은 **개별 Pod의 명세**다. Deployment의 템플릿에 계정 이름을 다시 써 넣는 과정이 아니다.

### 계정이 지정되면 토큰도 반드시 제공될까?

같은 Controller Pod에서 `automountServiceAccountToken`만 바꿔 보자. ServiceAccount 자체에는 자동 마운트 설정이 없다고 가정한다.

```diff
 spec:
   serviceAccountName: model-controller
+  automountServiceAccountToken: false
```

계정은 여전히 `platform/model-controller`다. 달라진 건 플러그인이 기본 인증 파일을 제공할 볼륨과 마운트 설정을 추가하지 않는다는 점이다. [같은 파일의 `shouldAutomount()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/admission/serviceaccount/admission.go#L254-L265)는 Pod 설정을 먼저 보고, 없으면 ServiceAccount 설정을 본다. 둘 다 생략하면 기본적으로 자동 마운트한다.

별도 인증 설정이 없는 이번 Controller에서 자동 마운트를 끄면 2절의 `InClusterConfig()`는 주소를 알아내도 토큰 파일을 읽지 못해 실패한다. 반대로 Kubernetes API를 호출할 일이 없는 `model-a`라면 계정은 그대로 두고 불필요한 토큰 제공만 끌 수 있다.

## 6. ServiceAccount 토큰은 어떻게 발급되고 전달될까?

다시 자동 마운트를 켠 원래 예제로 돌아가 보자. 처음에는 ServiceAccount Admission 플러그인이 토큰까지 발급한다고 생각했다. 그런데 [`mountServiceAccountToken()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/admission/serviceaccount/admission.go#L416-L484)이 Pod 명세에 추가한 건 토큰 값이 아니라 **어떤 파일을 어디에 제공할지에 대한 설정**이었다.

### 서로 다른 곳에서 온 파일 세 개가 왜 한 디렉터리에 있을까?

2절에서 본 `token`, `ca.crt`, `namespace`는 Controller 이미지에 들어 있던 파일이 아니다. Kubernetes에서는 Pod가 컨테이너에 제공할 파일들을 볼륨으로 정의하고, 컨테이너의 특정 경로에서 그 파일들이 보이도록 연결할 수 있다. 이 연결을 마운트라고 한다.

[Projected Volume](https://kubernetes.io/docs/concepts/storage/projected-volumes/)은 **여러 출처에서 필요한 값을 골라 하나의 볼륨 안에 어떤 파일로 보여 줄지 지정하는 방식**이다. 이번 Controller에서 사용하는 파일 세 개를 출처부터 따라가 보자.

{% include controller/projected-volume.html %}

[ServiceAccount 플러그인의 `TokenVolumeSource()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/admission/serviceaccount/admission.go#L485-L524)가 구성한 볼륨과 컨테이너의 마운트 설정을 함께 보면 다음과 같다. 볼륨 이름을 줄이고 일부 필드를 생략한 Pod 명세 예시다.

```yaml
spec:
  volumes:
    - name: api-access
      projected:
        sources:
          - serviceAccountToken:
              path: token
          - configMap:
              name: kube-root-ca.crt
              items:
                - key: ca.crt
                  path: ca.crt
          - downwardAPI:
              items:
                - fieldRef:
                    fieldPath: metadata.namespace
                  path: namespace
  containers:
    - name: controller
      volumeMounts:
        - name: api-access
          mountPath: /var/run/secrets/kubernetes.io/serviceaccount
          readOnly: true
```

가장 익숙한 값인 `platform`부터 따라가 보자. `downwardAPI`는 Pod가 자신의 정보를 API Server에 직접 요청하지 않고도 전달받을 수 있게 해 준다. 여기서는 Controller Pod의 `metadata.namespace` 값이 `platform`이다.

두 곳의 `name: api-access`가 같은 볼륨을 가리킨다. `mountPath`가 컨테이너 안에서 볼륨을 볼 위치라면 `path`는 그 안의 상대 경로다. `path: namespace`만 `path: ns`로 바꾸면 파일 이름은 `ns`가 되지만 그 안의 값은 여전히 `platform`이다.

마찬가지로 `path: token`은 토큰 값이 아니라 **앞으로 받을 토큰을 어디에 둘지** 지정한다. `automountServiceAccountToken: false`로 기본 주입을 끄면 이 볼륨과 마운트 설정이 자동으로 추가되지 않는다.

### 토큰을 요청하고 파일을 준비하는 주체는 kubelet이다

{% include controller/token-request.html %}

kubelet은 [pkg/volume/projected/projected.go의 `collectData()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/volume/projected/projected.go#L318-L362)에서 계정 이름과 함께 Pod의 이름과 UID를 지정해 토큰을 요청한다. UID는 같은 이름으로 Pod를 다시 만들어도 달라지는 식별자다. Controller가 아직 시작하기 전이므로 이 요청은 Controller가 아닌 **kubelet 자신의 자격 증명**으로 보낸다.

```http
POST /api/v1/namespaces/platform/serviceaccounts/model-controller/token
```

이 요청을 처리하는 쪽은 API Server의 [pkg/registry/core/serviceaccount/storage/token.go에 있는 `TokenREST.Create()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/registry/core/serviceaccount/storage/token.go#L78-L252)다. 계정과 연결할 Pod를 확인한 뒤 토큰을 발급한다. 이때의 POST와 나중에 Controller가 `model-a`를 만들기 위해 보내는 POST는 서로 다른 요청이다.

kubelet의 [pkg/volume/projected/projected.go에서 `SetUpAt()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/volume/projected/projected.go#L184-L239)은 `collectData()`로 각 출처에서 파일에 쓸 내용을 모은 뒤 `writer.Write()`로 볼륨에 반영한다. Controller 입장에서는 세 값의 출처가 달라도 일반 파일을 읽듯 접근할 수 있다.

세 파일 중 `namespace`는 `InClusterConfig()`가 API Server 주소를 정할 때 사용하지 않는다. 이 파일에 `platform`이 적혀 있어도 `default`에 Pod를 생성하는 요청을 보낼 수 있다.

### 토큰에 적힌 정보는 왜 믿을 수 있을까?

이 토큰은 JWT라는 형식으로 발급된다. 발급 정보와 계정 이름을 적고 발급자가 서명한 출입증이라고 생각하면 된다. 다음은 실제 토큰이 아니라 내용을 풀어 썼을 때 보이는 항목을 축약한 예시다.

```yaml
iss: <발급자>
sub: system:serviceaccount:platform:model-controller
aud: ["<이 토큰을 받을 API의 식별자>"]
exp: <만료 시각>
kubernetes.io:
  namespace: platform
  serviceaccount: {name: model-controller, uid: <계정 UID>}
  pod: {name: <Controller Pod 이름>, uid: <Pod UID>}
```

JWT는 서명 방식 등을 적은 헤더, 위와 같은 정보가 담긴 본문, 서명으로 구성된다. 본문은 암호화된 비밀 문서가 아니다. 내용을 읽을 수는 있어도 `sub`만 다른 계정으로 고치면 기존 서명이 맞지 않는다. 서버 인증서 검증용 `ca.crt`와 API Server가 토큰 서명을 검증할 때 쓰는 키는 역할이 다르다.

### 같은 계정을 쓰는 Pod는 토큰도 같을까?

앞에서는 한 직원의 사원증을 재발급하는 예를 들었다. Kubernetes에서는 한 계정에 유효한 토큰이 여러 개일 수도 있다. Controller의 복제본을 두 개로 늘린 뒤 한쪽 Pod만 교체해 보자. 토큰에 기록된 ServiceAccount UID와 Pod UID 중 어느 쪽이 바뀌는지 비교할 수 있다.

{% include controller/bound-token.html %}

기본 Projected Volume 방식에서는 **토큰은 Pod마다 다르지만 인증되는 계정은 같다.** B가 삭제되어 그 Pod에 연결된 토큰이 더 이상 유효하지 않아도 A의 토큰은 계속 쓸 수 있다. 반대로 같은 계정에 부여한 RBAC 권한은 두 Pod 모두 사용할 수 있다.

여기서 3절과 차이가 하나 있다. 서버 인증서는 복사해도 그것만으로는 이번 연결에 서명할 수 없었다. 그런데 JWT에 서명한 쪽은 Controller가 아니라 **토큰 발급자**다. Controller는 요청할 때마다 개인키로 새 서명을 만들지 않는다. 유효한 Bearer 토큰을 복사해 그대로 제시하면 다른 곳에서도 그 계정으로 인증될 수 있다. 토큰에 Pod UID가 적혀 있다는 사실은 그 Pod가 여전히 유효한지 확인하는 데 쓰이지, 요청이 실제로 그 Pod에서 출발했다는 증거가 되지는 않는다. 그래서 토큰을 로그에 남기지 않고, 보낼 서버부터 확인해야 한다.

### Controller를 재시작하지 않아도 되는 이유

[ServiceAccount 토큰 갱신](https://kubernetes.io/docs/tasks/configure-pod-container/configure-service-account/#serviceaccount-token-volume-projection)은 만료된 다음에야 시작되지 않는다. kubelet은 수명의 약 80%가 지났거나 발급 후 약 24시간이 지난 시점 중 이른 쪽을 기준으로 미리 갱신을 시도한다. [pkg/kubelet/token/token_manager.go의 `requiresRefresh()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/kubelet/token/token_manager.go#L169-L191)는 갱신 시점에 약간의 무작위 차이도 둔다.

kubelet이 새 토큰을 받아 파일을 갱신하더라도 프로그램이 시작할 때 읽은 문자열이 저절로 바뀌지는 않는다. 파일을 사용하는 쪽에서도 다시 읽어야 한다.

앞에서는 Pod를 교체했다. 이번에는 같은 Pod가 계속 실행되는 동안 토큰만 갱신되는 과정을 보자.

{% include controller/token-rotation.html %}

## 7. Controller는 토큰을 어떻게 요청에 포함할까?

`InClusterConfig()`로 돌아가 보면 `BearerToken`에는 처음 읽은 문자열이, `BearerTokenFile`에는 **다음에 다시 읽을 파일의 경로**가 들어간다.

client-go는 HTTP 요청 하나를 전송하고 응답을 받는 `RoundTripper`를 한 겹 감싼다. 이 코드가 전송 직전 기존 `Authorization` 헤더가 없는 요청에 토큰을 추가한다. 매번 디스크를 읽는 대신 캐시한 값을 쓰다가 다시 읽을 시점이 되면 파일에서 새 값을 가져온다. [transport/round_trippers.go의 `RoundTrip()`](https://github.com/kubernetes/client-go/blob/v0.31.2/transport/round_trippers.go#L283-L318)과 [transport/token_source.go의 `NewCachedFileTokenSource()`](https://github.com/kubernetes/client-go/blob/v0.31.2/transport/token_source.go#L67-L82)에서 두 역할을 구분할 수 있다.

이제 `r.Create(ctx, pod)`로 보낼 요청이 만들어졌다. 클러스터 A의 예시 주소를 사용하고 본문은 생략했다.

```http
POST /api/v1/namespaces/default/pods HTTP/1.1
Host: 10.96.0.1:443
Authorization: Bearer <현재 ServiceAccount 토큰>
```

헤더 이름은 `Authorization`이지만 여기 담긴 토큰으로 먼저 수행하는 일은 요청자 **인증**이다. 다음 요청에서 기존 TLS 연결을 재사용하더라도 HTTP 헤더에는 갱신된 토큰을 담을 수 있다. 토큰이 바뀔 때마다 TLS 연결을 새로 맺을 필요는 없다.

## 8. API Server는 Controller를 어떻게 인증할까?

### 토큰에서 사용자 정보로

API Server는 [bearertoken의 `AuthenticateRequest()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/authentication/request/bearertoken/bearertoken.go#L42-L75)에서 헤더의 `Bearer` 뒤에 있는 값을 꺼내 토큰 인증기에 전달한다. 이 예제의 ServiceAccount 토큰에 대해서는 두 가지를 구분해 확인한다.

- [pkg/serviceaccount/jwt.go의 `AuthenticateToken()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/serviceaccount/jwt.go#L334-L415): 신뢰하는 발급자의 토큰인지, 검증 키로 서명이 확인되는지, 이 API Server가 사용 대상에 포함되는지 검사한다.
- [pkg/serviceaccount/claims.go의 `Validate()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/serviceaccount/claims.go#L143-L239): 시간 조건을 확인하고, 연결된 ServiceAccount와 Pod가 유효한지 UID와 삭제 상태 등을 확인한다.

예를 들어 같은 이름의 Controller Pod를 지우고 새로 만들어도 이전 토큰에 적힌 Pod UID는 새 Pod와 맞지 않는다. 문자열로 된 계정 이름만 비교해서는 알 수 없는 차이다. 검증을 통과하면 API Server는 다음과 같은 사용자 정보를 얻는다. 일부 필드만 표시했다.

```yaml
username: system:serviceaccount:platform:model-controller
groups:
  - system:serviceaccounts
  - system:serviceaccounts:platform
  - system:authenticated
```

### Request Context는 왜 필요할까?

API Server가 동시에 두 요청을 처리한다고 생각해 보자. A의 인증이 끝난 직후 B의 인증이 끝났고, 이제 A의 권한을 검사할 차례다. 서버 전체가 `currentUser`라는 변수 하나를 공유한다면 마지막에 기록된 B의 권한으로 A를 검사할 수 있다. 변수에 한 번에 한 요청만 쓰게 해도 **어떤 요청의 결과인지**가 남지 않으면 같은 문제가 생긴다.

접수 창구에서 신분증을 확인한 뒤 담당자 책상에 이름을 하나만 적어 두는 대신, **각 신청서에 확인한 이름을 붙여 다음 창구로 넘기는 것**이 Request Context를 사용하는 방식이다.

{% include controller/request-context.html %}

Go의 [`context.Context`](https://pkg.go.dev/context)는 한 작업에 딸린 값뿐 아니라 취소 신호와 처리 기한도 여러 함수에 전달한다. HTTP 서버에서는 요청마다 `req.Context()`를 통해 해당 요청의 Context를 얻는다. Kubernetes의 [인증 필터 `withAuthentication()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/endpoints/filters/authentication.go#L119-L120)에서 실제로 다음 두 줄을 볼 수 있다.

```go
req = req.WithContext(genericapirequest.WithUser(req.Context(), resp.User))
handler.ServeHTTP(w, req)
```

안쪽부터 읽으면 다음과 같다.

1. `req.Context()`로 현재 요청의 Context를 가져온다.
2. [`WithUser()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/endpoints/request/context.go#L70-L79)는 기존 Context를 부모로 두고 인증 결과인 `resp.User`를 담은 새 Context를 만든다.
3. `req.WithContext(...)`가 새 Context를 사용하는 요청 복사본을 반환한다. 다음 핸들러에 이 요청을 넘긴다.
4. [인가 단계의 `GetAuthorizerAttributes()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/endpoints/filters/authorization.go#L100-L111)는 `request.UserFrom(ctx)`로 **지금 처리 중인 요청**의 사용자 정보를 읽는다. 토큰을 다시 해석할 필요가 없다.

그렇다면 맨 처음 `r.Create(ctx, pod)`에 넣었던 `ctx`가 여기까지 온 걸까? Controller의 `ctx`는 클라이언트 쪽 작업에 쓰인다. Go 객체가 HTTP를 타고 API Server로 복사되지는 않는다. 네트워크를 건넌 것은 토큰이 담긴 HTTP 요청이고, 검증 결과를 서버 쪽 Context에 넣은 주체는 API Server다. 2절에서 본 kubeconfig의 `current-context` 역시 접속 설정을 고르는 이름일 뿐 이 Context와는 다른 개념이다.

## 9. 마치며

내가 API Server 주소를 넣지 않아도 Controller가 연결될 수 있었던 건 kubelet이 컨테이너에 접속 정보를 제공하고 client-go가 이를 읽었기 때문이다. Controller는 서버 인증서를 검증한 뒤 토큰을 보냈고, API Server는 그 토큰을 검증해 요청자를 확인했다.

이제 API Server는 이 요청을 `platform/model-controller` 계정의 요청으로 처리한다. 이 계정이 `default`에 Pod를 만들 수 있는지는 아직 판단하지 않았다. 다음 글에서는 API Server가 방금 확인한 사용자 정보와 Pod 생성 요청을 어떤 권한 규칙에 대조하는지 살펴보려고 한다.
