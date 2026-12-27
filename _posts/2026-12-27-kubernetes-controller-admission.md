---
layout: post
category: learning
series: Kubernetes Controller Deep Dive
series_order: 4
css: /assets/css/deep-dive.css
title: "Kubernetes API Server는 어떻게 리소스를 변경하고 검증하는가?"
subtitle: "Kubernetes Controller Deep Dive #04 · Admission & Validation"
share-description: "GPU 요청량을 제한하는 정책은 Istio가 추가한 컨테이너까지 검사할까요? Pod 생성 요청을 따라 API Server가 명세를 변경하고 Pod 자체의 규칙과 클러스터 정책을 검사하는 순서를 살펴봅니다."
tags: [kubernetes, admission, validation, webhook, istio, CRD]
---

## Pod를 생성할 권한이 있다면 어떤 Pod든 생성할 수 있을까?

여러 팀이 하나의 Kubernetes 클러스터를 같이 사용한다고 생각해 보자. 각 팀에 Pod를 생성할 권한을 부여했는데, 한 팀에서 Pod 하나에 GPU를 100개나 요청했다.

그 팀이 Pod를 생성하지 못하게 하려는 건 아니다. 다른 팀도 GPU를 사용할 수 있도록 **Pod 한 개가 요청할 수 있는 GPU를 4개로 제한하고 싶다.**

[지난 글]({% post_url 2026-12-27-kubernetes-controller-authorization %})에서 사용한 `model-a`의 GPU 수만 바꿔 보자.

```diff
 resources:
   limits:
-    nvidia.com/gpu: 1
+    nvidia.com/gpu: 100
```

두 요청 모두 RBAC에서 허용됐다. `platform/model-controller`가 `default`에 Pod를 만들 권한이 있는지 확인할 때는 컨테이너가 GPU를 몇 개 요청하는지 보지 않았기 때문이다.

사내 레지스트리의 이미지만 허용하거나 서비스별로 비용을 집계하기 위해 `app` 라벨을 필수로 지정할 때도 마찬가지다. 요청자가 누구인지 알아도 **어떤 Pod를 만들려고 하는지** 확인하기 전에는 허용 여부를 결정할 수 없다.

반대로 매번 명세에 직접 적지 않아도 필요한 설정을 알아서 추가해 줬으면 할 때도 있다. 실제로 Istio에서 Sidecar 자동 주입을 켜고 Pod를 조회하면 내가 작성한 컨테이너 옆에 `istio-proxy`가 있었다. Pod를 띄울 때마다 Envoy의 이미지나 실행 옵션을 작성한 적은 없었다.

Kubernetes에서 이렇게 **저장하기 전에 요청한 명세를 바꾸거나 정책에 따라 요청을 거부**할 수 있는 기능이 [Admission](https://kubernetes.io/docs/reference/access-authn-authz/admission-controllers/)이다.

## API Server는 Pod를 저장하기 전에 어떤 과정을 거칠까?

두 가지를 한 Pod에 적용해 보니 순서가 궁금해졌다. 내가 작성한 컨테이너는 `inference` 하나인데 Istio가 Sidecar를 추가하면 두 개가 된다. GPU 요청량을 합산할 때는 어느 쪽을 보게 될까?

[1편]({% post_url 2026-12-24-kubernetes-controller-api-server %})에서 API Server가 `model-a` 생성 요청을 받아 처리한 경로를 다시 그려 봤다. 먼저 GPU를 1개 요청한 경우다. 2편에서는 요청자를, 3편에서는 권한을 확인했다. 이번에는 **인가를 통과한 시점부터 저장 직전까지** 점선 안의 네 단계를 따라가 보자.

```mermaid
flowchart TD
    accTitle: Controller의 Pod 생성 요청에서 인증과 인가를 거쳐 저장과 응답까지 이어지는 정상 경로
    req["Pod 생성 요청<br/>model-a"] --> authn["2편 Authentication<br/>요청자 확인"]
    authn --> authz["3편 Authorization<br/>Pod 생성 권한 확인"]
    subgraph focus[" "]
        decode["① Decoding<br/>요청 본문을 Pod 객체로 변환"]
        mutate["② Mutating Admission<br/>istio-proxy 컨테이너 추가"]
        resource["③ Resource Validation<br/>컨테이너 이름 중복 검사"]
        policy["④ Validating Admission<br/>GPU 합계 ≤ 4개 확인"]
        decode --> mutate --> resource --> policy
    end
    authz --> decode
    policy --> store["Storage · Pod 저장"]
    store --> response["201 Created<br/>Controller에 생성 결과 반환"]
    style focus fill:#f1f6ff,stroke:#215fc5,stroke-dasharray:5 4
    style response fill:#f1fbf5,stroke:#087342
```

처음에는 ③과 ④가 왜 따로 있는지 헷갈렸다. 컨테이너 이름이 중복되면 어느 클러스터에서든 잘못된 Pod다. 반면 GPU를 100개 요청하는 명세 자체는 유효할 수 있다. 4개라는 상한을 정한 쪽은 우리 클러스터의 운영자다.

> Kubernetes v1.31.2와 Istio 1.24.2의 구현을 살펴봤다. 예시에서는 Istio가 `istio-proxy`를 `spec.containers`에 추가하고, `inference`만 GPU를 요청한다고 가정한다. 각 비교는 `model-a`가 없는 상태에서 시작한다.

## ① Decoding: 요청 본문을 Pod 객체로 만든다

API Server가 받은 건 JSON으로 직렬화된 요청 본문이다. 뒤에서 컨테이너를 추가하고 GPU 수를 합산하려면 먼저 이 본문을 Go 코드에서 다룰 수 있는 Pod 객체로 읽어야 한다.

[serializer/versioning/versioning.go의 `Decode()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apimachinery/pkg/runtime/serializer/versioning/versioning.go#L125-L195)를 따라가 보니 JSON을 객체로 읽는 역직렬화가 끝난 뒤에도 두 가지 작업이 더 있었다.

```mermaid
flowchart TD
    accTitle: v1 Pod 요청을 역직렬화하고 기본값을 적용한 뒤 내부 Pod 타입으로 변환하는 순서
    body["요청 본문 · JSON<br/>apiVersion: v1, kind: Pod"]
    subgraph decoding[" "]
        read["역직렬화<br/>v1.Pod 객체 생성"]
        defaults["Defaulting<br/>GPU Request에 1 적용"]
        convert["Version Conversion<br/>내부 타입인 core.Pod로 변환"]
        read --> defaults --> convert
    end
    body --> read
    convert --> admission["② Mutating Admission"]
    style decoding fill:#f1f6ff,stroke:#215fc5,stroke-dasharray:5 4
```

API Server는 `apiVersion`과 `kind` 등의 정보를 바탕으로 요청 본문을 `v1` Pod로 읽는다. 이때 API의 타입과 Go 타입을 연결해 주는 등록부가 `Scheme`이다. API Server는 이 Pod에 기본값을 채운 뒤 내부 타입으로 변환한다. 이렇게 하면 외부에 제공하는 API 버전별 표현과 서버 안에서 검증 코드가 다루는 표현을 분리할 수 있다. 버전 간 변환은 다음 글에서 더 자세히 살펴보려고 한다.

### `limits`만 보냈는데 GPU 요청량은 어디서 왔을까?

처음 보낸 명세에는 GPU 수를 `limits`에만 적었다. 그런데 ②에 전달할 Pod에는 `requests`도 있다. `inference` 컨테이너에서 달라진 부분이다.

```diff
 resources:
   limits:
     nvidia.com/gpu: 1
+  requests:
+    nvidia.com/gpu: 1
```

[pkg/apis/core/v1/defaults.go의 `SetDefaults_Pod()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/apis/core/v1/defaults.go#L167-L183)는 `limits`에 있는 리소스별로 `requests`에 같은 키가 있는지 확인한다. `nvidia.com/gpu`가 없으니 Limit으로 지정한 1을 복사한다.

처음에는 요청에 없던 필드라면 Mutating Admission에서 추가했을 거라고 생각했다. 그런데 **Admission이 처음 받는 Pod에 이미 GPU Request가 들어 있다.**

## ② Mutating Admission: 클러스터 설정에 맞게 Pod를 변경한다

그러면 CPU Request도 같은 방식으로 채우면 되지 않을까? 이번에는 CPU를 지정하지 않으면 한 팀은 `500m`을, 다른 팀은 `200m`을 사용하기로 했다고 하자. 앞에서처럼 Pod의 `limits`만 읽어서는 어느 값을 넣을지 알 수 없다. Pod가 속할 네임스페이스의 설정을 확인해야 한다.

API Server는 ①에서 만든 Pod와 요청 정보를 Admission Controller라는 플러그인에 전달한다. 예를 들어 `default`에 [LimitRange](https://kubernetes.io/docs/concepts/policy/limit-range/)로 CPU 기본값을 정해 두면 내장 플러그인인 `LimitRanger`가 그 값을 적용한다.

### 같은 Pod를 여러 플러그인이 변경한다면?

[admission/chain.go의 `Admit()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/admission/chain.go#L30-L65)에서 변경 플러그인을 호출하는 부분이다.

```go
for _, handler := range admissionHandler {
    if !handler.Handles(a.GetOperation()) {
        continue
    }
    if mutator, ok := handler.(MutationInterface); ok {
        err := mutator.Admit(ctx, a, o)
        if err != nil {
            return err
        }
    }
}
```

이번 `CREATE`를 처리하는 플러그인 중 변경 기능을 구현한 플러그인의 `Admit()`을 차례로 호출한다. 앞에서 바꾼 Pod를 다음 플러그인이 이어받는다. 에러가 나면 즉시 중단하므로 **변경 단계에서도 요청을 거부할 수 있다.**

[인증 편]({% post_url 2026-12-25-kubernetes-controller-authentication %})에서 봤던 [ServiceAccount 플러그인의 `Admit()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/admission/serviceaccount/admission.go#L137-L187)이 좋은 예다. `model-a`에 사용할 계정을 적지 않으면 `serviceAccountName: default`를 넣는다. 반면 존재하지 않는 계정을 직접 지정했다면 `default`로 바꾸지 않고 요청을 거부한다.

### 작성한 적 없는 `istio-proxy`는 누가 추가했을까?

계정이나 CPU 기본값을 넣는 코드는 Kubernetes에 있었다. 그런데 Envoy의 이미지와 실행 옵션까지 Kubernetes에서 정하지는 않는다. API Server가 별도 서버인 `istiod`에 현재 Pod를 보내고, `istiod`가 돌려준 변경 사항을 적용한다. 이렇게 요청 처리 중에 외부 서버를 호출해 변경을 맡기는 방식이 Mutating Admission Webhook이다.

[Istio 자동 주입](https://istio.io/latest/docs/setup/additional-setup/sidecar-injection/)을 예로 `MutatingWebhookConfiguration`에서 호출 대상을 결정하는 부분만 단순화해 봤다.

```yaml
rules:
  - operations: ["CREATE"]
    apiGroups: [""]
    apiVersions: ["v1"]
    resources: ["pods"]
namespaceSelector:
  matchLabels:
    istio-injection: enabled
```

`rules`는 Pod 생성 요청을 고른다. `namespaceSelector`가 확인하는 것은 `model-a`의 라벨이 아니라 **Pod가 속할 `default` 네임스페이스의 라벨**이다. 위 설정에서 `default`에 `istio-injection: enabled` 라벨이 없으면 API Server는 이 Webhook을 호출하지 않는다. `model-a`에는 `inference`만 남는다.

반대로 라벨이 일치하면 API Server는 `AdmissionReview`의 `request.object`에 현재 Pod를 담아 `istiod`를 호출한다. **호출 여부는 API Server가, 실제 주입 여부는 `istiod`가 결정한다.** Istio의 [pkg/kube/inject/webhook.go에 있는 `inject()`](https://github.com/istio/istio/blob/1.24.2/pkg/kube/inject/webhook.go#L1121-L1129)를 보면 주입이 필요 없을 때는 패치 없이 요청을 허용한다.

아래는 `istiod`도 `model-a`에 Sidecar가 필요하다고 판단한 경우다.

```mermaid
sequenceDiagram
    accTitle: API Server가 호출 조건을 확인하고 istiod가 주입을 결정하면 API Server가 패치를 적용한다
    participant A as API Server
    participant I as istiod
    Note over A: 호출 조건 확인<br/>컨테이너 1개
    A->>I: AdmissionReview<br/>model-a 전달
    Note over I: 주입 결정<br/>패치 생성
    I-->>A: AdmissionReview<br/>JSON Patch 포함
    Note over A: 패치 적용<br/>컨테이너 2개
```

같은 파일의 [`injectPod()`](https://github.com/istio/istio/blob/1.24.2/pkg/kube/inject/webhook.go#L454-L510)가 주입할 명세를 만들고 [`createPatch()`](https://github.com/istio/istio/blob/1.24.2/pkg/kube/inject/webhook.go#L717-L730)가 원본과의 차이를 구한다. 컨테이너 추가만 남기면 다음과 같은 JSON Patch가 된다.

```json
[{
  "op": "add",
  "path": "/spec/containers/-",
  "value": {"name": "istio-proxy", "image": "registry.example.com/proxyv2:v1"}
}]
```

`istiod`가 저장된 Pod에 다시 PATCH 요청을 보내는 게 아니다. 아직 `model-a`는 저장되지 않았다. **API Server가 처리 중인 Pod의 컨테이너 목록 끝에 `istio-proxy`를 추가한다.** Kubernetes의 [mutating/dispatcher.go에 있는 `callAttrMutatingHook()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/mutating/dispatcher.go#L352-L387)에서 이 패치를 적용한다.

위 규칙은 Deployment가 아니라 Pod의 생성 요청에만 적용된다. 그래서 Deployment의 `spec.template`에는 없던 Sidecar가 실제 Pod에만 보일 수 있다.

## ③ Resource Validation: 변경된 명세가 Pod의 규칙에 맞는지 검사한다

그런데 만약 Webhook이 실수로 새 컨테이너의 이름까지 `inference`로 지정한 패치를 돌려주면 어떻게 될까?

```diff
 spec:
   containers:
     - name: inference
       image: registry.example.com/model-a:v1
+    - name: inference
+      image: registry.example.com/proxyv2:v1
```

원본에는 컨테이너가 하나뿐이었다. ①에서 요청을 읽을 때만 검사했다면 이 중복을 발견할 수 없다. 그래서 API Server는 **②에서 변경한 결과를 Pod 전용 검증 코드에 넘긴다.**

처음에는 이 검사도 Validating Admission이 하는 줄 알았다. 호출 순서를 확인하려고 [endpoints/handlers/create.go의 `createHandler()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/endpoints/handlers/create.go#L182-L209)를 따라가 봤다. `requestFunc`를 먼저 정의하지만 실제로 호출하는 시점은 `mutatingAdmission.Admit()`이 성공한 뒤다. 이때 검증 Admission을 실행할 함수를 생성 요청과 함께 저장 계층에 넘긴다.

두 검사가 어디서 갈리는지 보여주는 곳은 [registry/generic/registry/store.go의 `Store.create()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go#L470-L510)였다.

```go
// 호출 순서만 남긴 의사 코드. 각 단계에서 에러가 나면 중단한다.
rest.BeforeCreate(e.CreateStrategy, ctx, obj)  // ③ 리소스 자체 검증
createValidation(ctx, obj.DeepCopyObject())   // ④ 검증 Admission
e.Storage.Create(ctx, key, obj, ...)          // 저장
```

첫 줄의 `CreateStrategy`는 리소스에 따라 다르다. 공통 저장 코드에서 Pod의 컨테이너 이름과 Service의 포트를 같은 방법으로 검사할 수는 없기 때문이다.

이번 요청에서 [registry/rest/create.go의 `BeforeCreate()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/registry/rest/create.go#L93-L146)는 [pod/strategy.go의 `podStrategy.Validate()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/registry/core/pod/strategy.go#L117-L122)를 통해 `ValidatePodCreate()`를 호출한다. 그 안에서 [core/validation/validation.go의 `validateContainers()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/apis/core/validation/validation.go#L3623-L3645)가 두 번째 `inference`를 만나면 이름이 중복됐다는 에러를 추가한다.

이 경우에는 GPU를 1개만 요청해도 거부된다. GPU 상한을 검사하는 두 번째 줄까지 도달하지 못했기 때문이다.

## ④ Validating Admission: 이 클러스터에서 허용할 Pod인지 판단한다

이번에는 정상적으로 `istio-proxy`를 추가하고 `inference`의 GPU 수만 100개로 바꿔 보자. 컨테이너 이름도 다르고 Pod 자체의 규칙에도 어긋나지 않는다. 이 Pod를 거부하려면 Pod 생성 요청에 우리 클러스터의 정책을 적용해야 한다.

이제 앞에서 본 두 번째 줄의 `createValidation()`이 실행된다. [registry/rest/create.go의 `AdmissionToValidateObjectFunc()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/registry/rest/create.go#L191-L224)가 만든 이 함수는 검증 플러그인에 **변경된 Pod의 복사본**을 넘긴다. ②와 달리 이 단계에서는 명세를 다시 고치지 않는다.

### GPU를 합산할 때 Sidecar도 포함될까?

검증 Webhook에서 `spec.containers`의 GPU Request를 합산한다고 가정하자. 아래는 그 정책을 Go로 작성한 예시다.

```go
func validateGPU(pod *corev1.Pod) error {
    var total int64
    for _, container := range pod.Spec.Containers {
        gpu := container.Resources.Requests["nvidia.com/gpu"]
        total += gpu.Value()
    }
    if total > 4 {
        return fmt.Errorf("GPU 요청량 초과: %d > 4", total)
    }
    return nil
}
```

반복문은 `inference`와 `istio-proxy`를 모두 방문한다. Sidecar가 GPU를 요청하지 않으니 합계는 `100 + 0`이다. 처음에 `limits`만 바꿨는데도 이 정책에 걸리는 이유는 ①에서 빠진 `requests`를 같은 값으로 채웠기 때문이다.

다만 **이 코드는 `spec.containers`만 검사한다.** [Istio의 Native Sidecar 설정](https://github.com/istio/istio/blob/1.24.2/manifests/charts/istio-control/istio-discovery/files/injection-template.yaml#L164-L173)처럼 `istio-proxy`가 `spec.initContainers`에 들어가면 이 반복문에서 보이지 않는다. Pod 전체의 GPU 요청량을 제한하려면 [Kubernetes의 `PodRequests()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/api/v1/resource/helpers.go#L47-L132)처럼 Init Container의 실행 방식도 고려해야 한다.

아래 예시에서는 합계가 4개를 넘으면 검증 Webhook이 `AdmissionReview` 응답에 `allowed: false`와 `status.code: 403`을 함께 담아 반환한다고 가정했다. [거부 응답을 처리하는 `ToStatusErr()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/admission/plugin/webhook/errors/statuserror.go#L27-L55)를 보면 상태 코드를 생략했을 때는 `403`이 아니라 `400`을 사용한다.

{% include controller/admission-gpu.html %}

이 예시의 `403 Forbidden`은 RoleBinding을 더 만들어도 해결되지 않는다. Pod 생성 권한은 이미 있었고, 거부된 이유는 두 컨테이너의 GPU 요청량 합계가 4개를 넘었기 때문이다.

### 같은 생성 요청이라도 어디서 거부될까?

지금까지는 GPU 수만 바꿨다. 이번에는 정상 요청에서 한 가지씩 바꿔 어디까지 진행되는지 비교해 봤다. ②에서는 주입 요청이 허용됐다고 가정한다.

```mermaid
flowchart TD
    accTitle: 컨테이너 타입 오류는 디코딩에서, 중복 이름은 Pod 자체 검증에서, GPU 상한 초과는 검증 Admission에서 중단된다
    decode["① 본문 해석"]
    mutate["② Sidecar 추가"]
    resource["③ 이름 검사"]
    policy["④ GPU 검사"]
    decode --> mutate --> resource --> policy --> store["저장 시도"]
    decode --> typeErr["거부 · 타입 오류<br/>배열 대신 문자열"]
    resource --> duplicate["거부 · 이름 중복<br/>inference 두 개"]
    policy --> quota["거부 · 상한 초과<br/>GPU 100개"]
    classDef rejected fill:#fff5f4,stroke:#b52728
    class typeErr,duplicate,quota rejected
    style store fill:#f1fbf5,stroke:#087342
```

예를 들어 `spec.containers`에 배열 대신 문자열을 보내면 ①에서 Pod로 읽을 수 없다. ②에서 Webhook이 수정해 줄 기회조차 없다. 반면 이름 중복은 ②에서 새로 생길 수 있기 때문에 변경 후에 검사해야 한다.

### ResourceQuota로 제한하면 되지 않을까?

[ResourceQuota](https://kubernetes.io/docs/concepts/policy/resource-quotas/)로 `default`의 GPU 요청량을 8개로 제한해도 아무도 GPU를 요청하지 않은 상태라면 한 Pod가 8개를 전부 요청할 수 있다. 반대로 이미 6개를 요청했다면 `model-a`가 4개만 요청해도 총합이 10개라서 거부된다. **네임스페이스 총량과 Pod 한 개의 상한은 다른 정책이다.**

### 변경과 검증을 같은 플러그인이 맡는다면?

②에서 CPU 기본값을 넣었던 `LimitRanger`는 CPU 상한도 검사할 수 있다. [limitranger/admission.go의 `Admit()`과 `Validate()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/plugin/pkg/admission/limitranger/admission.go#L109-L122)를 연달아 실행할 것 같지만, 두 호출 사이에 Sidecar가 추가된다.

```mermaid
flowchart TD
    accTitle: LimitRanger의 변경과 검증 사이에 Sidecar 주입과 Pod 자체 검증이 수행되는 순서
    before["② LimitRanger.Admit()<br/>inference에 CPU 기본값 적용"]
    inject["② Webhook 패치 적용<br/>istio-proxy 추가"]
    check["③ Resource Validation<br/>컨테이너 두 개의 명세 검사"]
    after["④ LimitRanger.Validate()<br/>두 컨테이너의 CPU 상한 검사"]
    before --> inject --> check --> after
    classDef same fill:#f1f6ff,stroke:#215fc5
    class before,after same
```

Kubernetes v1.31.2의 [pkg/kubeapiserver/options/plugins.go에 정의된 `AllOrderedPlugins`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/kubeapiserver/options/plugins.go#L63-L103)에서 관련 호출만 남겼다. CPU 기본값을 넣을 때는 없었던 `istio-proxy`도 상한을 검사할 때는 대상에 포함된다.

모든 검사를 통과하고 저장까지 성공하면 API Server는 생성된 Pod와 함께 `201 Created`를 반환한다. 아직 이 Pod를 실행할 노드까지 정해진 것은 아니다.

## Webhook이 응답하지 않으면 어떻게 될까?

앞에서 GPU 100개를 요청한 `model-a`는 검증 서버가 `allowed: false`라고 응답해서 거부됐다. 그런데 검증 서버가 재시작 중이라 아무런 응답도 받지 못했다면 API Server는 이 Pod를 생성해도 될까?

이때 API Server가 어떻게 처리할지를 Webhook마다 정하는 설정이 [`failurePolicy`](https://kubernetes.io/docs/reference/access-authn-authz/extensible-admission-controllers/#failure-policy)다. 예를 들어 GPU 검증 Webhook에 다음과 같이 설정했다고 하자.

```yaml
# ValidatingWebhookConfiguration의 webhooks 항목 중 일부
timeoutSeconds: 5
failurePolicy: Fail
```

API Server가 검증 결과를 기다리는 시간은 최대 5초다. 그 안에 응답이 오지 않으면 Webhook 호출에 실패한 것으로 보고 `failurePolicy`에 따라 처리한다.

- **`Fail`**: GPU 제한을 지켰는지 확인할 수 없으므로 Pod 생성 요청을 거부한다. 이 설정이 기본값이다.
- **`Ignore`**: 응답하지 않은 Webhook의 검사만 건너뛰고 나머지 검사를 진행한다. 다른 검사에서 막지 않으면 GPU를 100개 요청한 Pod도 저장될 수 있다.

여기서 `Ignore`가 무시하는 건 **호출 실패**다. 검증 서버가 `allowed: false`를 돌려줬다면 호출은 성공한 것이므로 두 설정 모두 Pod 생성을 거부한다.

아래에서 GPU 요청량은 100개로 고정하고, 검증 서버가 거부 응답을 보냈을 때와 5초 동안 응답하지 않았을 때를 비교해 보자.

{% include controller/admission-failure.html %}

②에서 `istiod`를 호출할 때도 같은 선택이 필요하다. 실패를 무시하면 Sidecar 없이 Pod가 생성될 수 있다. 반대로 `Fail`이면 주입 서버가 복구될 때까지 대상 Pod를 새로 만들지 못할 수 있다.

### 변경 Webhook은 왜 같은 요청을 다시 받을 수 있을까?

모든 컨테이너에 환경변수를 추가하는 Webhook이 `istiod`보다 먼저 실행됐다고 하자. 당시에는 `inference`밖에 없었으니 나중에 추가된 `istio-proxy`에는 환경변수가 없다.

`reinvocationPolicy: IfNeeded`를 설정하면 뒤에서 객체가 변경됐을 때 이 Webhook이 다시 호출될 수 있다. 이때 두 컨테이너에 무조건 환경변수를 추가하면 `inference`에는 같은 항목이 두 개 생긴다. 각 컨테이너에 빠진 항목만 추가해야 몇 번을 호출해도 결과가 같다. 이런 성질을 멱등성이라고 한다.

## 정책을 검사할 때마다 Webhook 서버가 필요할까?

별도 서버를 운영하지 않아도 API Server 안에서 검사할 수 있는 조건이 있다. 이때도 리소스 자체의 규칙을 정할지, 이미 정의된 리소스에 정책을 적용할지에 따라 ③과 ④로 나뉜다.

### ③ 직접 정의한 리소스의 필드 범위를 제한한다면

Pod 대신 `Model`이라는 사용자 정의 리소스를 만든다고 하자. Kubernetes에 `ValidateModelCreate()`가 미리 구현돼 있지 않아도 리소스 정의서(CRD)의 OpenAPI 스키마에 `spec.gpuCount`의 허용 범위를 적을 수 있다.

```yaml
gpuCount:
  type: integer
  minimum: 1
  maximum: 4
```

`Model`에 `gpuCount: 100`을 보내면 API Server가 [customresource/strategy.go의 `Validate()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiextensions-apiserver/pkg/registry/customresource/strategy.go#L201-L224)에서 스키마를 기준으로 거부한다. 다만 이 규칙은 **`Model`에만 적용된다.** 별도의 Pod 생성 요청인 `model-a`까지 제한하지는 않는다.

### ④ 기존 Pod API에 클러스터 정책을 적용한다면

이번에는 도입부처럼 Pod를 생성할 때 `app` 라벨을 필수로 지정해 보자. [ValidatingAdmissionPolicy](https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/)에 다음과 같이 CEL 표현식으로 조건을 작성한다.

```yaml
# Pod CREATE를 대상으로 하는 정책의 일부
validations:
  - expression: "has(object.metadata.labels) && 'app' in object.metadata.labels"
    message: "Pod에 app 라벨이 필요합니다."
```

`ValidatingAdmissionPolicyBinding`으로 이 정책을 적용하고 `validationActions`에 `Deny`를 지정하면 별도 서버를 호출하지 않고 API Server가 라벨이 없는 요청을 거부한다.

이 정책은 새로 들어오는 Pod 생성 요청을 검사한다. 오늘 정책을 설치해도 어제 생성한 Pod의 라벨이 바뀌지는 않는다.

## 마치며

`model-a`의 GPU 요청량을 검사할 때는 내가 작성한 `inference`와 Istio가 추가한 `istio-proxy`가 모두 들어 있었다. API Server가 명세를 변경한 뒤 Pod 자체의 규칙과 클러스터 정책을 차례로 검사하기 때문이다.

이번에는 `v1` Pod를 따라갔다. 다음 글에서는 같은 `Model`을 여러 API 버전으로 제공할 때 구버전 클라이언트가 보낸 객체를 어떤 버전으로 저장하고 다시 읽어 주는지 살펴보려고 한다.
