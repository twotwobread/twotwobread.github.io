---
layout: post
category: learning
series: Kubernetes Controller Deep Dive
series_order: 5
title: "Kubernetes API Server는 어떻게 하나의 리소스를 여러 버전으로 제공하는가?"
subtitle: "Kubernetes Controller Deep Dive #05 · API Versioning & Conversion Webhook"
share-description: "v1.Pod를 core.Pod로 변환하면 etcd에도 내부 타입으로 저장할까요? Pod의 디코딩 과정에서 출발해 구버전으로 생성한 Model을 여러 API 버전으로 읽고 쓰는 과정을 살펴봅니다."
tags: [kubernetes, CRD, versioning, conversion, webhook, controller-runtime]
---

## Kubernetes는 왜 API에 버전을 붙일까?

[지난 글]({% post_url 2026-12-27-kubernetes-controller-admission %})에서 `model-a` Pod를 생성할 때 GPU Request를 생략해도 Admission에서는 GPU 1개를 요청한 것으로 보였다. API Server가 요청을 디코딩하면서 GPU Limit에 맞춰 기본값을 채웠기 때문이다.

그런데 디코딩은 여기서 끝나지 않았다. API Server는 기본값까지 채운 `v1.Pod`를 다시 `core.Pod`로 변환했다.

이미 JSON을 Go 구조체로 읽었는데 왜 같은 Pod를 표현하는 구조체가 하나 더 필요할까? 그리고 검증을 마친 `core.Pod`를 그대로 etcd에 저장할까? 이 두 질문을 풀려면 먼저 클라이언트가 사용하는 API가 바뀔 때 어떤 문제가 생기는지 살펴볼 필요가 있다.

### 기존 클라이언트가 읽던 필드를 옮기면 어떻게 될까?

사용자가 GPU 개수를 지정하면 Controller가 그에 맞게 Pod를 관리한다고 가정해 보자. 이를 위해 `Model`이라는 리소스를 직접 정의했다. 이렇게 사용자가 정의한 리소스를 Custom Resource(CR)라고 한다.

아래 `Model`과 요청·응답은 가상의 예시다. 구현은 Kubernetes `v1.31.2`와 controller-runtime `v0.19.1`을 기준으로 살펴봤다.

처음에는 GPU 개수만 받으면 됐다. 이후 GPU 종류도 지정할 수 있도록 관련 필드를 `gpu` 아래에 묶었다. 그러자 기존 Controller가 읽던 `spec.gpuCount`가 사라졌다.

```diff
 spec:
-  gpuCount: 2
+  gpu:
+    count: 2
```

Controller 내부에서 Pod를 만드는 방법만 바꿨다면 사용자는 계속 같은 YAML을 제출할 수 있다. 반면 필드 위치를 바꾸면 기존 YAML을 제출하는 사용자도, 그 필드를 읽는 Controller도 영향을 받는다. 모두 동시에 코드를 바꿀 수 없다면 어떻게 해야 할까?

기존 경로로 요청한 클라이언트에는 여전히 `gpuCount`를 제공하고, 새 구조를 사용할 준비가 된 클라이언트에는 다른 버전의 API를 제공할 수 있다. 이후 다른 자원까지 `resources` 아래에 묶으면서 다음 세 버전을 함께 제공한다고 해 보자.

| API 버전 | GPU 2개를 요청하는 필드 |
|---|---|
| `v1alpha1` | `spec.gpuCount: 2` |
| `v1beta1` | `spec.gpu.count: 2` |
| `v1` | `spec.resources.gpu.count: 2` |

`v1alpha1`으로 `default` 네임스페이스에 `model-a`라는 Model을 생성했다고 가정하자. Pod와 Model은 서로 다른 리소스다. 이제 **같은 Model을 두 버전으로 조회**해 보자.

```http
GET /apis/ml.example.com/v1alpha1/namespaces/default/models/model-a
GET /apis/ml.example.com/v1/namespaces/default/models/model-a
```

경로에서 버전만 다르다. Kubernetes는 같은 시점에 API Group, Resource, Namespace, Name이 같으면 [같은 객체로 식별한다](https://kubernetes.io/docs/reference/using-api/api-concepts/#resource-uris). 두 요청으로 조회한 `metadata.uid`도 같다. Kubernetes에서는 하나의 객체를 요청한 API 버전에 맞춰 표현한다.

이제 두 가지 문제가 남았다. API Server는 서로 다른 표현을 어떻게 처리할까? 또 하나의 객체를 저장할 때는 그중 어떤 버전을 선택할까? 먼저 Kubernetes에 기본으로 포함된 리소스의 처리 방식을 살펴본 뒤 직접 정의한 `Model`에 적용할 수 있는지 확인해 보자.

## 내장 리소스는 어떤 타입으로 처리하고 저장할까?

### 외부에 제공하는 버전과 내부에서 처리하는 타입

API 버전마다 필드 위치가 다르면 같은 검증 규칙도 버전마다 다른 곳에서 값을 읽어야 한다. 각 버전의 차이를 변환 함수에서 처리하고 그 결과를 공통 타입에 담으면, 검증 코드는 한 곳에서만 값을 읽으면 된다.

Kubernetes가 내장 리소스를 다룰 때 이 방식을 사용한다. 클라이언트와 주고받는 API 표현을 External Version, API Server 안에서 공통으로 처리하는 표현을 Internal Version이라고 한다.

지난 글의 Pod로 돌아가 보자. `v1`으로 요청을 받으면 API Server는 [`v1.Pod`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/api/core/v1/types.go)를 [`core.Pod`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/apis/core/types.go)로 변환한다. 두 타입은 서로 다른 Go 패키지에 정의되어 있다.

지난 글에서 API 타입과 Go 타입을 연결하는 등록부로 소개한 [`runtime.Scheme`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apimachinery/pkg/runtime/scheme.go)이 여기서도 쓰인다. Scheme은 Group, Version, Kind(GVK)에 해당하는 Go 타입 외에도 기본값을 적용하는 함수와 타입 사이의 변환 함수를 관리한다. Pod는 [`Convert_v1_Pod_To_core_Pod()`와 그 역방향 함수](https://github.com/kubernetes/kubernetes/blob/v1.31.2/pkg/apis/core/v1/conversion.go#L372-L403)를 Kubernetes 코드에서 확인할 수 있다.

### 그러면 etcd에도 core.Pod를 저장할까?

처음에는 Internal Version이 etcd에 저장되는 버전이라고 생각했다.

그런데 API Server가 저장할 때 사용하는 [`NewStorageCodec()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/server/storage/storage_codec.go#L82-L105)을 보면 두 버전을 따로 받는다. 객체를 기록할 때는 `StorageVersion`으로 인코딩하고 읽을 때는 `MemoryVersion`으로 디코딩한다. 내장 리소스의 [`InMemoryEncodingFor()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/server/storage/resource_encoding_config.go#L103-L113)가 기본으로 반환하는 값이 `runtime.APIVersionInternal`이다.

저장할 때 사용할 API 표현을 Storage Version이라고 한다. `v1`으로 요청한 Pod를 `v1`으로 저장하는 경로를 정리하면 다음과 같다.

| 단계 | API Server가 사용하는 Go 타입 |
|---|---|
| 요청 본문을 역직렬화한다 | `v1.Pod` |
| 기본값을 적용하고 내부 타입으로 변환해 검증한다 | `core.Pod` |
| 저장할 버전으로 변환한 뒤 바이트로 직렬화한다 | `v1.Pod` |

**세 가지 역할에 등장한 Go 타입은 두 개다.** 이 경우 External Version과 Storage Version이 같아서 저장할 때 다시 `v1.Pod`를 사용한다.

Pod의 두 타입과 변환 함수는 모두 API Server를 빌드할 때 포함된다. 그런데 이미 실행 중인 API Server가 오늘 내가 작성한 `Model` 구조체를 어떻게 알 수 있을까?

## API Server는 직접 정의한 Model을 어떻게 처리할까?

### Go 타입 등록과 CRD 설치

Kubebuilder로 Controller를 만들 때 `Model`의 Go 구조체를 한 번 작성했는데, 이 정의가 두 곳에서 쓰인다. 하나는 Controller를 빌드할 때고, 다른 하나는 클러스터에 등록할 리소스 명세를 만들 때다.

```mermaid
flowchart TD
    accTitle: 같은 Model 타입에서 Controller 바이너리와 API Server에 설치할 CRD가 만들어진다
    T["Model Go 타입과 Marker"]
    T -->|go build| B["Controller 바이너리"]
    T -->|controller-gen| Y["CRD YAML"]
    B -->|시작 시 AddToScheme| S["Controller의 Scheme<br/>GVK와 Go 타입"]
    Y -->|kubectl apply| R["API Server에 등록한 CRD<br/>버전별 필드와 검증 규칙"]
```

Controller는 시작할 때 `mlv1.AddToScheme(scheme)`을 호출해 `v1.Model` 타입을 등록한다. 이 Scheme은 Controller 프로세스의 메모리에 있다. API Server가 이 메모리를 공유하지는 않는다.

한편 Kubebuilder 프로젝트에서 [`make manifests`](https://github.com/kubernetes-sigs/kubebuilder/blob/v4.3.1/testdata/project-v4/Makefile#L46-L49)를 실행하면 `controller-gen`이 Go 타입과 코드 주석에 작성한 설정(Marker)을 읽어 CustomResourceDefinition(CRD) YAML을 생성한다. 이 파일을 클러스터에 적용해야 API Server가 `Model`이라는 새 리소스를 제공할 수 있다.

**CRD는 어떤 Model을 만들 수 있는지 정의하고, CR은 그 정의를 따라 생성한 개별 객체다.** 예제에서 CRD의 이름은 `models.ml.example.com`이고, 우리가 만들 CR의 이름은 `model-a`다.

### API Server가 Model의 Go 타입 없이 요청을 읽는 방법

이제 Controller가 `Model` 생성 요청을 보내면 양쪽에서 어떤 정보를 사용하는지 살펴보자.

```mermaid
flowchart TB
    accTitle: Controller는 Go 타입을 등록하고 API Server는 CRD를 읽어 같은 Model 요청을 처리한다
    subgraph ctl["Controller 프로세스"]
        S["Scheme<br/>mlv1.Model ↔ GVK"]
        M["RESTMapper<br/>GVK ↔ GVR"]
        C["Client"]
        C -->|타입 확인| S
        C -->|경로 확인| M
    end
    subgraph api["kube-apiserver 프로세스"]
        D["Discovery API"]
        R["CRD<br/>models.ml.example.com"]
        H["CR 요청 처리기"]
        U["Unstructured"]
        R -->|리소스 정보| D
        R -->|버전별 스키마| H
        H -->|본문 디코딩| U
    end
    D -.->|리소스 조회 응답| M
    C -->|POST models| H
```

Controller 쪽에서는 RESTMapper가 `Model`이라는 Kind에 대응하는 Resource가 `models`라는 정보를 찾는다. 이렇게 얻은 Group, Version, Resource(GVR)와 네임스페이스 범위를 사용해 요청 경로를 구성한다.

반대편의 API Server는 요청 경로에서 이미 `ml.example.com`과 `models`를 얻었다. [`crdHandler.ServeHTTP()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/customresource_handler.go#L250-L280)는 두 값을 조합해 `models.ml.example.com`이라는 CRD를 찾는다.

CRD에는 `Model`의 필드 구조와 제약 조건을 기술한 OpenAPI 스키마가 들어 있다. 예를 들어 `v1alpha1`의 스키마 일부를 다음과 같이 정의할 수 있다.

```yaml
# spec.versions[] 중 v1alpha1의 일부
schema:
  openAPIV3Schema:
    type: object
    properties:
      spec:
        type: object
        properties:
          gpuCount:
            type: integer
            minimum: 1
```

API Server의 [`unstructuredCreator.New()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/customresource_handler.go#L1131-L1137)는 CR을 담을 때 `unstructured.Unstructured`를 생성한다. 이 구조체의 `Object` 필드는 `map[string]interface{}`다. 여기에 요청 데이터를 담고 위 스키마로 검증하면 `ModelSpec` 타입 없이도 `gpuCount: -1`을 거부할 수 있다.

Controller의 Go 구조체에서 GPU 개수 필드에 붙인 `json:"gpuCount"` 태그와 위 스키마의 `gpuCount`는 같은 이름을 사용한다. 그래서 `v1alpha1`으로 주고받는 동안에는 양쪽 모두 `spec.gpuCount`에서 값을 읽을 수 있다.

### v1alpha1으로 요청한 Model은 어떤 버전으로 저장할까?

`Model`의 CRD에서 각 버전의 `served`와 `storage` 설정을 살펴보자. 버전별 스키마는 잠시 생략했다.

```yaml
spec:
  group: ml.example.com
  names:
    kind: Model
    plural: models
  scope: Namespaced
  versions:
    - name: v1alpha1
      served: true
      storage: false
    - name: v1beta1
      served: true
      storage: false
    - name: v1
      served: true
      storage: true
```

`served: true`인 세 버전 모두 외부에서 요청할 수 있다. 이 중 `storage: true`인 버전은 정확히 하나다. 위 설정에서는 클라이언트가 `v1alpha1`으로 `model-a`를 생성해도 API Server는 `v1`으로 저장한다.

## GPU 개수를 어느 필드로 옮길까?

구버전 클라이언트가 `spec.gpuCount: 2`를 보냈다고 해 보자. API Server는 `v1alpha1` 스키마에 따라 2가 1 이상의 정수인지 확인할 수 있다. 이제 `v1`으로 저장하려면 이 값을 어디에 넣어야 할까?

두 버전의 OpenAPI 스키마에서 `spec` 아래의 필드 정의를 비교해 봤다. 아래의 `---`를 기준으로 위가 `v1alpha1`, 아래가 `v1`이다.

```yaml
# v1alpha1의 spec
type: object
properties:
  gpuCount:
    type: integer
    minimum: 1
---
# v1의 spec
type: object
properties:
  resources:
    type: object
    properties:
      gpu:
        type: object
        properties:
          count:
            type: integer
            minimum: 1
          type:
            type: string
```

`v1`에서 `count` 옆에 있는 `type`은 GPU 종류를 담는 선택 필드다. 예를 들어 `spec.resources.gpu.type`에 `A100`을 지정할 수 있다.

`v1`에는 `gpuCount`가 없다. GPU 개수를 나타내는 필드는 `resources.gpu.count`다. 두 필드 모두 1 이상의 정수를 받지만, **`gpuCount`의 값을 `resources.gpu.count`로 복사하라는 규칙은 어느 스키마에도 없다.** 이 규칙은 `Model` API를 설계한 개발자가 Conversion Webhook에 구현한다.

CRD의 `spec.conversion.strategy` 설정에 따라 API Server가 처리하는 방식을 비교해 보자.

| 전략 | `v1alpha1`에서 `v1`으로 변환할 때 |
|---|---|
| `None` | `apiVersion`을 바꾼다. `resources.gpu.count`에 2를 채워 주지는 않는다. |
| `Webhook` | API Server가 목표 버전과 객체를 Webhook에 보낸다. 이 예제의 변환 함수는 `gpuCount`에서 읽은 2를 `resources.gpu.count`에 넣는다. |

### API Server는 어디로 변환을 요청할까?

`Model`의 CRD에 변환을 담당할 Webhook 서버의 주소를 지정한다. 클러스터 안의 Service를 사용하는 예시다. 인증서 관련 설정은 생략했다.

```yaml
spec:
  conversion:
    strategy: Webhook
    webhook:
      conversionReviewVersions: ["v1"]
      clientConfig:
        service:
          namespace: model-system
          name: model-webhook-service
          path: /convert
          port: 443
```

여기서는 Controller와 Webhook 서버를 같은 Manager에서 실행한다고 가정했다. 세 버전의 `Model` 타입을 Manager의 Scheme에 등록해 두면 Webhook에서도 이 타입을 사용할 수 있다. controller-runtime의 [`registerConversionWebhook()`](https://github.com/kubernetes-sigs/controller-runtime/blob/v0.19.1/pkg/builder/webhook.go#L231-L244)는 Manager의 Scheme을 변환 핸들러에 넘기고 `/convert` 경로에 등록한다.

API Server는 위 Service를 통해 `/convert`에 HTTPS 요청을 보낸다. 이때 주고받는 메시지가 `ConversionReview`다. 설정의 `conversionReviewVersions: ["v1"]`은 이 **메시지 형식의 버전**이다. `Model`을 어느 버전으로 변환할지는 요청 안의 `desiredAPIVersion`으로 전달한다.

### Webhook에 무엇을 보내고 무엇을 돌려받을까?

구버전 클라이언트가 `model-a`를 생성하면 저장 과정에서 API Server가 Webhook에 보내는 [`ConversionReview`](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/#webhook-conversion)는 다음과 같다. 요청과 응답에서 변환에 필요한 부분만 남겼다.

```yaml
request:
  uid: "req-1"
  desiredAPIVersion: ml.example.com/v1
  objects:
    - apiVersion: ml.example.com/v1alpha1
      kind: Model
      metadata: {name: model-a, namespace: default}
      spec: {gpuCount: 2}
```

```yaml
response:
  uid: "req-1"
  result: {status: Success}
  convertedObjects:
    - apiVersion: ml.example.com/v1
      kind: Model
      metadata: {name: model-a, namespace: default}
      spec:
        resources:
          gpu: {count: 2}
```

지난 글의 `AdmissionReview`에서는 요청을 허용할지, 어떤 수정을 적용할지 응답했다. 이번에는 API Server가 `desiredAPIVersion`으로 목표 버전을 지정하고 Webhook이 그 버전으로 변환한 객체를 돌려준다. LIST처럼 한 번에 여러 객체를 변환할 수 있어 `objects`는 배열이다. 응답에서도 각 객체의 순서를 유지해야 한다.

## 버전이 늘어날 때 변환 함수를 줄이는 방법

이제 Conversion Webhook을 직접 구현하는 입장에서 생각해 보자. 방금 살펴본 요청은 `v1alpha1`의 `gpuCount`를 `v1`의 `resources.gpu.count`에 옮기면 된다. 반대로 `v1`으로 저장된 객체를 구버전 클라이언트가 조회하려면 값을 다시 `gpuCount`로 옮기는 함수도 필요하다.

그런데 `Model`에는 `v1beta1`도 있다. 이 버전에서는 GPU 개수를 `gpu.count`에 담는다. 어떤 버전이 들어와도 나머지 두 버전으로 변환할 수 있도록 방향마다 함수를 하나씩 작성해 보자.

```mermaid
flowchart TD
    accTitle: 세 버전을 직접 연결하면 세 쌍에 양방향 변환 함수가 필요하다
    A["v1alpha1<br/>gpuCount"]
    B["v1beta1<br/>gpu.count"]
    V["v1<br/>resources.gpu.count"]
    A <--> B
    A <--> V
    B <--> V
```

그림에서 선 하나마다 양방향으로 함수가 두 개씩 필요하니 총 6개다. 여기에 네 번째 버전을 추가하면 기존 세 버전 각각에 대해 새 버전으로 가는 함수와 돌아오는 함수를 작성해야 한다. 버전 하나를 추가하는 데만 6개가 더 필요하다.

그런데 그림에서 `v1alpha1`과 `v1beta1`을 직접 연결한 선을 지워도 두 버전 사이를 오갈 수 있다. 이미 구현한 `v1alpha1 → v1`과 `v1 → v1beta1`을 차례로 호출하면 된다.

### 하나의 버전을 거쳐 변환하는 Hub and Spoke 패턴

이 방법을 모든 버전에 적용해 보자. 변환의 중심으로 사용할 버전 하나를 정하고 나머지 버전은 그 중심과만 연결한다. 바퀴의 중심축과 바퀴살처럼 연결되는 모양에서 중심을 **Hub**, 중심에 연결된 각 버전을 **Spoke**라고 부른다.

```mermaid
flowchart LR
    accTitle: v1을 중심에 두면 두 버전은 각각 v1과 오가는 변환만 구현하면 된다
    A["v1alpha1 · Spoke<br/>gpuCount"]
    H["v1 · Hub<br/>resources.gpu.count"]
    B["v1beta1 · Spoke<br/>gpu.count"]
    A <--> H
    H <--> B
```

이제 `v1alpha1`을 담당하는 코드는 `v1beta1`에 어떤 필드가 있는지 몰라도 된다. `gpuCount`와 `resources.gpu.count` 사이에서 값을 옮기는 두 방향만 구현하면 된다. 같은 방식으로 `v1beta1`도 두 방향을 구현하니 총 4개다. Hub를 그대로 두고 네 번째 버전을 추가한다면 이번에는 함수 두 개만 더 작성하면 된다.

버전이 N개일 때 구현해야 하는 변환 함수 수를 Big O로 비교해 보자. 여기서 세는 단위는 한 방향으로 변환하는 함수 하나다. 모든 버전을 직접 연결하면 각 버전에서 나머지 N−1개 버전으로 가는 함수가 필요하다. Hub를 하나 정하면 N−1개의 Spoke마다 함수 두 개면 된다.

| 비교 기준 | 모든 버전 직접 연결 | Hub and Spoke |
|---|---|---|
| N개 버전의 전체 함수 수 | N(N−1)개 · **O(N²)** | 2(N−1)개 · **O(N)** |
| N개에서 하나 더 추가할 때 | 2N개 · **O(N)** | 2개 · **O(1)** |

예를 들어 버전이 20개라면 직접 연결할 때는 380개, Hub를 거치면 38개를 구현한다. 21번째 버전을 추가할 때도 직접 연결하면 40개를 더 작성해야 하지만, 기존 Hub를 유지하면 2개만 추가하면 된다.

대신 두 Spoke 사이의 변환은 두 단계를 거친다. 첫 단계에서 GPU 개수를 Hub에 담지 못하면 다음 단계에서 복원할 방법이 없다. 이 예제에서는 세 버전이 모두 표현할 수 있는 GPU 개수를 따라가 보자.

### controller-runtime은 어떤 타입이 Hub인지 어떻게 알까?

앞에서 Webhook 서버의 Scheme에 `Model` 타입 세 개를 등록했다. 이 중 `v1.Model`을 변환의 중심으로 쓰겠다는 걸 controller-runtime에 어떻게 알려줄까?

controller-runtime은 [`Hub`와 `Convertible` 인터페이스](https://github.com/kubernetes-sigs/controller-runtime/blob/v0.19.1/pkg/conversion/conversion.go#L21-L36)를 제공한다. 먼저 `v1` 패키지의 `Model` 타입에 다음 메서드를 추가한다.

```go
// v1 패키지
func (*Model) Hub() {}
```

메서드 본문이 비어 있다. controller-runtime은 이 메서드를 구현했는지 확인해 `v1.Model`이 변환의 중심이라는 것을 알아낸다. 실제로 GPU 개수를 옮기는 코드는 두 Spoke인 `v1alpha1.Model`과 `v1beta1.Model`에 작성한다.

| 각 Spoke가 구현할 메서드 | 값을 읽는 곳 | 값을 쓰는 곳 |
|---|---|---|
| `ConvertTo(dst Hub)` | 자기 자신 | 인자로 받은 Hub |
| `ConvertFrom(src Hub)` | 인자로 받은 Hub | 자기 자신 |

아래는 `v1alpha1` 패키지에서 두 메서드를 구현하는 예시다. 가상의 `Model`에서 메타데이터와 GPU 개수를 옮기는 부분만 남겼다. `mlv1`은 `v1` 패키지의 별칭이다.

```go
func (src *Model) ConvertTo(dstRaw conversion.Hub) error {
    dst := dstRaw.(*mlv1.Model)
    src.ObjectMeta.DeepCopyInto(&dst.ObjectMeta)
    dst.Spec.Resources.GPU.Count = src.Spec.GPUCount
    return nil
}

func (dst *Model) ConvertFrom(srcRaw conversion.Hub) error {
    src := srcRaw.(*mlv1.Model)
    src.ObjectMeta.DeepCopyInto(&dst.ObjectMeta)
    dst.Spec.GPUCount = src.Spec.Resources.GPU.Count
    return nil
}
```

`ConvertFrom()`은 `v1`의 GPU 개수를 읽지만 종류는 읽지 않는다. `v1alpha1`의 `spec`에는 종류를 옮길 필드가 없기 때문이다. 이 코드로 구버전 Controller가 객체를 다시 쓰면 어떤 일이 생기는지 뒤에서 확인해 보자.

예를 들어 `v1alpha1` 객체를 `v1beta1`으로 바꿔 달라는 요청이 들어오면 controller-runtime의 [`convertViaHub()`](https://github.com/kubernetes-sigs/controller-runtime/blob/v0.19.1/pkg/webhook/conversion/conversion.go#L138-L158)는 다음 순서로 두 함수를 호출한다.

1. 출발지인 `v1alpha1.Model`의 `ConvertTo()`가 `spec.gpuCount`에서 2를 읽어 `v1.Model`의 `spec.resources.gpu.count`에 쓴다.
2. 목적지인 `v1beta1.Model`의 `ConvertFrom()`이 방금 채운 `v1.Model`에서 2를 읽어 자신의 `spec.gpu.count`에 쓴다.

앞의 `ConversionReview`처럼 목표 버전이 이미 `v1`이라면 [첫 번째 변환만으로 끝난다](https://github.com/kubernetes-sigs/controller-runtime/blob/v0.19.1/pkg/webhook/conversion/conversion.go#L123-L136).

### Hub로 정한 버전이 저장 버전도 결정할까?

처음에는 `v1.Model`에 `Hub()`를 구현한 이유가 `v1`으로 저장하기 위해서라고 생각했다. CRD에서 `storage: true`를 지정한 버전도 `v1`이었기 때문이다.

두 설정을 구분하기 위해 `v1alpha1` 생성 요청과 Hub는 고정하고 저장 버전만 바꿔 봤다. 아래는 두 설정에서 저장까지의 경로를 비교한 예시다.

| 설정과 결과 | 처음 설정 | 저장 버전만 변경 |
|---|---|---|
| Webhook의 Hub | `v1` | `v1` |
| CRD에서 `storage: true`인 버전 | `v1` | `v1beta1` |
| API Server가 지정한 목표 버전 | `v1` | `v1beta1` |
| Webhook 내부 변환 경로 | `v1alpha1 → v1` | `v1alpha1 → v1 → v1beta1` |
| etcd에 저장할 버전 | `v1` | `v1beta1` |

오른쪽에서도 `v1.Model`은 만들어진다. 다만 두 함수가 Webhook 메모리에서 값을 주고받는 동안에만 쓰인다. **저장할 버전은 API Server가 CRD를 보고 정한다. 그 버전까지 어떤 경로로 변환할지는 Webhook이 정한다.**

## model-a를 만들고 읽고 수정할 때 변환은 언제 일어날까?

이제 처음 CRD 설정대로 Hub와 저장 버전을 모두 `v1`으로 두고, GPU 2개를 요청하는 `model-a` 한 개를 끝까지 따라가 보자.

### CREATE 요청 한 번에 왜 두 방향의 변환이 필요할까?

구버전 클라이언트가 `v1alpha1`으로 `model-a`를 생성하면 API Server는 `v1`으로 바꿔 저장한다. 그런데 클라이언트는 생성 결과도 `v1alpha1`으로 받아야 한다.

```mermaid
sequenceDiagram
    accTitle: API Server는 생성 요청을 v1으로 저장하고 저장에 사용한 데이터를 v1alpha1으로 변환해 응답한다
    participant C as Client
    participant A as API Server
    participant W as Webhook
    participant E as etcd
    C->>A: POST v1alpha1
    A->>W: 목표 v1
    W-->>A: v1 객체
    A->>E: v1 기록
    E-->>A: 성공, revision
    Note over A: 저장에 쓴 데이터 디코딩
    A->>W: 목표 v1alpha1
    W-->>A: v1alpha1 객체
    A-->>C: 201 Created
```

Kubernetes v1.31.2에서 CRD 요청 처리기를 구성하는 [`getOrCreateServingInfoFor()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/customresource_handler.go#L815-L840)를 보면 저장소에 쓸 때와 읽을 때 변환할 버전을 다음과 같이 지정한다.

```go
// 저장소 설정 중 두 필드만 발췌
decoderVersion: schema.GroupVersion{Group: crd.Spec.Group, Version: v.Name},
encoderVersion: schema.GroupVersion{Group: crd.Spec.Group, Version: storageVersion},
```

`v1alpha1` 요청을 처리하는 쪽에서 `v.Name`은 `v1alpha1`이고 `storageVersion`은 `v1`이다. Pod를 읽을 때는 공통 내부 타입인 `core.Pod`로 변환했다. 여기서는 저장된 데이터를 `v1alpha1`으로 변환해 `Unstructured`에 담는다.

저장한 객체를 응답으로 돌려주려면 GET을 한 번 더 해야 할까? [etcd3의 `store.Create()`](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiserver/pkg/storage/etcd3/store.go#L194-L258)를 보면 인코딩한 `data`를 가지고 있다가 쓰기가 성공하면 그 데이터와 저장 결과의 revision을 `decode()`에 넘긴다. 이때 응답에 사용할 객체가 만들어진다. 그래서 저장 직후 별도의 GET 없이도 역방향 변환이 일어난다.

### 같은 Model을 두 버전으로 조회하면 어떤 값이 돌아올까?

처음에 비교했던 두 GET 경로로 돌아가 보자. 이번에는 방금 저장한 `v1` 데이터를 저장소에서 직접 읽는 경우다.

```mermaid
sequenceDiagram
    accTitle: 저장소에서 v1을 직접 읽으면 v1alpha1 응답을 만들 때만 버전 변환이 필요하다
    participant C as Client
    participant A as API Server
    participant E as etcd
    participant W as Webhook
    C->>A: GET v1
    A->>E: model-a 조회
    E-->>A: v1 데이터
    A-->>C: v1 객체
    C->>A: GET v1alpha1
    A->>E: model-a 조회
    E-->>A: v1 데이터
    A->>W: 목표 v1alpha1
    W-->>A: v1alpha1 객체
    A-->>C: v1alpha1 객체
```

`v1`으로 조회하면 `spec.resources.gpu.count`에서 2를 읽는다. `v1alpha1`으로 조회하면 Webhook이 같은 값을 `spec.gpuCount`에 넣어 준다. 조회 후에도 저장된 객체는 `v1` 그대로다.

API Server의 Watch Cache에서 이미 요청한 버전의 객체를 읽을 수 있다면 그 GET을 위해 etcd를 다시 읽거나 Webhook을 호출할 필요가 없다.

### 기존 Controller를 수정하지 않고 v1을 제공할 수 있을까?

처음에 필드 위치를 바꾸면서 걱정했던 건 기존 Controller가 `spec.gpuCount`를 찾지 못한다는 점이었다. 이번에는 Controller 코드를 그대로 두고 사용자만 `v1`으로 전환해 보자.

[1편]({% post_url 2026-12-24-kubernetes-controller-api-server %})에서 살펴본 것처럼 Controller는 WATCH를 통해 객체의 변경 사항을 전달받는다. 기존 Controller는 여전히 `v1alpha1` 경로로 `default` 네임스페이스의 Model을 WATCH하고 있다.

```http
GET /apis/ml.example.com/v1alpha1/namespaces/default/models?watch=true
```

이 상태에서 사용자가 `v1`으로 `model-a`의 GPU 개수를 2개에서 4개로 늘리고 GPU 종류도 지정했다.

```yaml
# 사용자가 v1으로 수정한 Model의 일부
spec:
  resources:
    gpu:
      count: 4
      type: A100
```

API Server는 [WATCH를 요청한 버전에 맞춰 변경된 객체를 변환한다](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/#webhook-conversion). 앞의 예시처럼 Webhook이 GPU 개수만 옮긴다면 Controller가 받는 이벤트는 다음과 같다.

```yaml
# v1alpha1 WATCH 이벤트의 일부
type: MODIFIED
object:
  apiVersion: ml.example.com/v1alpha1
  kind: Model
  metadata:
    namespace: default
    name: model-a
  spec:
    gpuCount: 4
```

사용자가 수정한 필드는 `spec.resources.gpu.count`였지만 기존 Controller는 계속 `spec.gpuCount`에서 4를 읽을 수 있다. **이벤트에 담긴 객체의 버전은 Controller가 WATCH를 요청할 때 선택한 버전이다.** 변환은 API Server가 Watch Cache를 갱신하는 과정에서도 일어날 수 있다.

그런데 사용자가 함께 지정한 `A100`은 이벤트 어디에도 없다. 기존 Controller는 GPU가 4개 필요하다는 사실은 알지만 어떤 종류를 요청했는지는 알 수 없다.

### Controller가 라벨만 추가해도 GPU 종류가 사라질까?

Controller가 읽은 `v1alpha1` 객체에는 GPU 개수만 있다. 이 시점에도 etcd에 저장된 `v1` 객체에는 `type: A100`이 남아 있다.

이제 Controller가 Reconcile 과정에서 `model-a`에 `managed: "true"` 라벨을 추가한다고 가정해 보자. 코드에서 수정한 곳은 `metadata.labels` 한 군데지만 `Update()`를 호출하면 PUT 요청 본문에는 `v1alpha1` 객체 전체가 들어간다.

아래 그림은 저장할 객체를 만드는 과정에 집중해 API Server의 기존 객체 조회, 동시성 검사와 PUT 응답은 생략했다. `v1`에서 GPU 종류는 선택 필드이고, 변환 함수는 GPU 개수만 옮긴다고 가정했다.

```mermaid
sequenceDiagram
    accTitle: Controller가 라벨을 추가해 보낸 객체에는 GPU 종류가 없어 v1으로 변환한 결과를 저장하면 기존 A100 값이 사라진다
    participant C as Controller
    participant A as API Server
    participant W as Webhook
    participant E as etcd

    Note over C: v1alpha1<br/>gpuCount: 4
    Note over E: 저장된 v1<br/>count: 4<br/>type: A100

    C->>C: 라벨 추가
    C->>A: PUT v1alpha1
    A->>W: ConversionReview<br/>목표 v1
    Note over W: 입력 v1alpha1<br/>managed: "true"<br/>gpuCount: 4
    W->>W: ConvertTo()
    Note over W: 변환 결과 v1<br/>managed: "true"<br/>count: 4<br/>type 필드 없음
    W-->>A: v1 객체
    A->>E: v1 조건부 저장
    E-->>A: 저장 성공
    Note over E: 저장된 v1<br/>managed: "true"<br/>count: 4<br/>type 필드 없음
```

`ConvertTo()`가 실행될 때는 아직 etcd에 `A100`이 있다. 그런데 왜 이 값을 복원하지 못했을까?

API Server는 수정 요청을 처리하면서 기존 객체를 조회한다. 하지만 **저장할 객체를 변환해 달라고 Webhook에 보낸 `ConversionReview`에는 비교할 기존 `v1` 객체가 들어 있지 않다.** `ConvertTo()`가 입력에서 읽을 수 있는 GPU 정보는 `gpuCount: 4`뿐이다. 그래서 `count`에 4를 채워도 `type`에 넣을 값은 알 수 없다.

이 변환 결과를 새로 저장하는 데 성공하면 그때 기존 `type: A100`이 사라진다. Controller가 라벨만 바꿨더라도 PUT으로 보낸 객체 전체가 저장의 기준이 되기 때문이다.

### 구버전으로 왕복해도 A100을 남기려면

`v1alpha1`의 `spec`에 GPU 종류를 담을 자리가 없다면 `metadata.annotations`에 값을 보관하는 방법이 있다. 예를 들어 앞의 `ConvertFrom()`에서 GPU 개수를 옮길 때 종류도 함께 기록한다.

```yaml
# v1에서 v1alpha1으로 변환한 결과의 일부
metadata:
  annotations:
    ml.example.com/gpu-type: "A100"
spec:
  gpuCount: 4
```

Controller가 이 annotation을 유지한 채 라벨을 추가하면 `ConvertTo()`는 `ml.example.com/gpu-type`에서 `A100`을 읽어 `spec.resources.gpu.type`을 복원할 수 있다. 구버전 Controller가 GPU 종류를 이해하지 못해도 값은 전달할 수 있다. 이 방법을 쓸 때는 `v1 → v1alpha1 → v1`으로 왕복한 뒤 `managed` 라벨과 `type: A100`이 모두 남는지 확인해야 한다.

## 모든 클라이언트를 v1으로 옮기면 구버전을 제거해도 될까?

이제 Controller도 `v1`으로 업그레이드해서 GPU 종류까지 읽고 쓸 수 있다고 가정해 보자. 사용자도 모두 `v1`을 쓴다. 더 이상 `v1alpha1` 요청이 들어오지 않는다면 Webhook에서 `v1alpha1` 변환 코드를 지워도 될까?

지금까지 다룬 `model-a`는 처음부터 `v1`으로 저장했다. 이번에는 생성 시점만 바꿔서, `v1alpha1`만 제공하던 시절에 만든 `model-a`를 따라가 보자.

| 작업 | 현재 `storage: true` | `model-a`의 저장 버전 |
|---|---|---|
| `model-a` 생성 | `v1alpha1` | `v1alpha1` |
| CRD의 저장 버전 변경 | `v1` | `v1alpha1` |
| `v1`으로 GET | `v1` | `v1alpha1` |
| GPU 개수를 수정해 저장 | `v1` | `v1` |

CRD 설정을 변경해도 기존 객체를 일괄적으로 다시 쓰지 않는다. GET으로 변환된 결과를 읽어도 저장 버전은 그대로다. 모든 클라이언트를 `v1`으로 전환했더라도 이전 데이터가 남아 있다면 `v1` 조회에 변환이 필요할 수 있다. 이때 Webhook이 응답하지 않으면 읽기까지 실패할 수 있다.

### 구버전 변환 코드는 언제 지울 수 있을까?

CRD의 `status.storedVersions`에는 그동안 저장 버전으로 지정한 버전들이 기록된다. 예를 들어 `[v1alpha1, v1]`이라면 두 형식의 객체가 남아 있을 수 있다. 이 목록만으로는 구버전 객체가 몇 개 남았는지 알 수 없고, 마지막 객체를 다시 써도 이전 버전이 자동으로 사라지지 않는다.

기존 객체도 새 저장 버전으로 다시 기록하는 작업을 Storage Version Migration이라고 한다. 예를 들어 새 저장 버전을 지정한 뒤 기존 Model을 모두 조회하고 변경 없이 다시 쓰는 방법이 있다. 이때 각 객체의 쓰기가 성공했는지 확인해야 한다.

그래서 [구버전 제거 절차](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/#upgrade-existing-objects-to-a-new-stored-version)에서는 두 가지를 따로 확인한다.

1. **클라이언트 전환**을 확인한다. 구버전으로 WATCH하던 Controller까지 새 버전으로 옮긴 뒤 이전 버전의 `served`를 `false`로 바꾸고 남은 요청이 있는지 살핀다.
2. **저장 데이터 전환**을 확인한다. 새 저장 버전을 지정한 뒤 기존 객체도 해당 버전으로 다시 기록한다. 마이그레이션 완료를 확인한 뒤 `status.storedVersions`에서 이전 버전을 제거한다.

두 작업이 끝나면 `spec.versions`에서 이전 버전 정의를 제거하고 마지막으로 Webhook에서 해당 버전의 변환 지원을 제거할 수 있다.

## 마치며

지난 글에서 보았던 `v1.Pod → core.Pod` 변환은 API Server가 검증 코드를 공통 타입으로 작성할 수 있게 해 준다. 내부에서 어떤 타입을 쓰는지와 저장할 때 어떤 버전을 쓰는지는 별도로 결정한다.

`Model`에서는 같은 `default/model-a`를 두 버전으로 읽었다. API Server는 요청한 버전이나 저장할 버전을 지정했고, Webhook은 GPU 개수를 어느 필드로 옮길지 결정했다. `v1`을 Hub로 거쳐 `v1beta1`으로 저장할 수 있었던 이유도 여기에 있다.

가장 기억에 남은 건 기존 Controller가 라벨 하나를 추가하는 과정이었다. `gpuCount`에서 4를 읽을 수 있었어도 그 객체를 다시 쓰면 `A100`이 사라질 수 있었다. **기존 클라이언트가 새 객체를 읽을 수 있는지와 다시 썼을 때 원래 정보가 남는지는 따로 확인해야 한다.**

다음 글에서는 두 Controller가 동시에 같은 이름의 객체를 생성하려고 할 때 API Server가 etcd에 어떻게 기록하고, 어느 지점에서 한쪽 요청이 `AlreadyExists`로 실패하는지 따라가 보려고 한다.
