# Kubernetes Controller Deep Dive

체크는 발행이 아니라 **초안 완료**를 뜻한다. 발행 여부는 각 편의 경로와 진행 기록을 확인한다.

## 출발점

`Reconcile()`이 반환된 뒤, 사용자가 CR을 다시 수정하지 않아도 누가 상태의 변화를 발견하고 어떤 작업을 다시 실행할까? 한 번의 API 요청에서 출발해 저장된 상태가 Controller에 다시 전달되는 경로까지 따라간다.

Deployment 생성부터 실제 컨테이너 실행, cgroup 및 장치 사용 프로세스 추적은 [Runtime 시리즈](kubernetes-runtime-deep-dive.md)에서 관리한다. 직접 구현한 Controller와 실험 결과는 AI Homelab 프로젝트 글로 구분한다.

## 시각 자료 참고

- [시각화 기준](../writing/visuals.md)에 따라 구체적인 입력과 상태 변화를 짧은 코드로 연결한다. `_includes/controller/`의 `api-architecture.html`(구조 비교), `create-race.html`(시퀀스), `pod-request.html`(단계별 분기), `replicas.html`(상태 변화)을 참고한다.
- 02에서 발행한 예시: 설정 우선순위는 `client-config.html`, 파일·키의 관계와 TLS 메시지 순서는 `certificate.html` → `server-proof.html`, 발급과 사용 주체의 차이는 `token-request.html`, 상태 변화는 `bound-token.html`, 요청별 정보 비교는 `request-context.html`을 참고한다.
- 01: Pod 생성 요청의 전체 흐름과 API Server의 역할. 활성 Pod 2/3/4개 비교는 Reconcile 편에서 활용한다. 07: 네트워크 분할에서 Linearizable/Serializable 읽기 비교. 08: 같은 초기 수량에서 단순 쓰기와 CAS 재시도의 차이. 개념 예시를 실측값과 구분한다.

## 집필 순서

1편은 전체 경로, 2편은 연결과 인증, 3편은 인가, 4편은 Admission과 검증을 다룬다. 5편은 하나의 리소스를 여러 버전으로 표현하는 방법을, 6편부터는 저장소의 보장과 클라이언트가 책임질 부분을 구분한다.

- [x] **01. Kubernetes API Server는 어떻게 요청을 처리하는가?** · API Request Lifecycle — `_posts/2026-12-24-kubernetes-controller-api-server.md` · 발행 커밋 `a189371`, origin/master 푸시 완료. 한 건의 Pod 생성 요청을 HTTPS 전송부터 응답까지 추적한다. 403 사례는 인가와 검증의 차이를 설명할 때만 사용한다.
- [x] **02. Kubernetes Controller와 API Server는 어떻게 서로를 인증하는가?** · Authentication — `_posts/2026-12-25-kubernetes-controller-authentication.md` · 초안 `7daf98f`, 발행 `969c27d` · origin/master 푸시 후 [공개 글](https://twotwobread.github.io/2026-12-25-kubernetes-controller-authentication/) HTTP 200 및 본문 확인.
- [x] **03. Kubernetes API Server는 어떻게 요청자의 권한을 확인하는가?** · Authorization & RBAC — `_posts/2026-12-27-kubernetes-controller-authorization.md` · 시각화 `1cac23c`, 발행 `dca1e20` · origin/master 푸시 후 [공개 글](https://twotwobread.github.io/2026-12-27-kubernetes-controller-authorization/) HTTP 200 및 제목·본문 확인. 인증된 요청에서 출발해 Authorizer의 판단과 RBAC 규칙 탐색을 따라간다. Kubebuilder는 규칙을 배포하는 사례로 다룬다.
- [x] **04. Kubernetes API Server는 어떻게 리소스를 변경하고 검증하는가?** · Admission & Validation — `_posts/2026-12-27-kubernetes-controller-admission.md` · 발행 PR 기준 경로. `model-a`의 GPU 요청과 Istio Sidecar Injection.
- [x] **05. Kubernetes API Server는 어떻게 하나의 리소스를 여러 버전으로 제공하는가?** · API Versioning & Conversion Webhook — `_posts/2026-12-29-kubernetes-controller-version-conversion.md` · 발행 PR 기준 경로. 같은 Model을 여러 버전으로 읽고 쓰면서 GPU 종류가 유실될 수 있는 조건을 살핀다.
- [ ] **06. Kubernetes 객체는 어떻게 etcd에 저장되는가?** — API 표현과 저장 표현, Registry와 Storage 인터페이스, Key, 인코딩 및 응답 객체. 두 Controller가 같은 이름으로 생성을 시도하는 사례(`create-race.html`)로 etcd 조건부 생성과 409 AlreadyExists를 설명한다. 독립적인 질문이 부족하면 07과 통합한다.
- [ ] **07. etcd는 어떻게 분산 환경에서 데이터 일관성을 보장하는가?** — 네트워크 분리, Raft Quorum, Commit과 Apply, ReadIndex, Linearizable/Serializable Read.
- [ ] **08. Kubernetes는 어떻게 동시성 충돌을 방지하는가?** — 개별 연산이 선형화 가능해도 Lost Update가 발생하는 이유. MVCC, CAS, Transaction, `resourceVersion`의 보호 범위.
- [ ] **09. Typed 객체와 Dynamic Client는 무엇이 다른가?** — 타입 의존성, Unstructured, 직렬화, 기존 구조체가 모르는 신규 필드의 보존 여부.
- [ ] **10. Kubernetes 객체를 안전하게 수정하는 방법** — Update, Merge Patch, DeepCopy, Optimistic Lock, 충돌 후 재계산과 멱등성.
- [ ] **11. Kubernetes Controller에서 오래된 데이터가 조회되는 이유** — 쓰기 응답과 다음 읽기의 차이. Watch Cache와 Local Cache, APIReader, 읽기 일관성. Informer 학습 후 마무리한다.

## 앞 다섯 편의 경계

### 01. API 요청의 전체 흐름

1. `Create()` 호출에서 출발해 정상 요청의 전체 경로를 먼저 보여준다.
2. HTTPS, ServiceAccount Bearer Token → Authentication → Authorization
3. 디코딩 → Mutating Admission → 리소스 자체 검증 → Validating Admission
4. Storage → etcd 저장 → HTTP 응답, 읽기와의 차이 및 List-Watch 소개
5. 다음 글에서 각 처리 단계를 순서대로 더 깊이 다룬다고 짧게 예고한다.

구현 기준: Kubernetes v1.31.2, controller-runtime v0.19.1. 당시 운영 클러스터 버전으로 단정하지 않는다.

### 02. 연결과 인증 — 발행 기록

- **출발점:** API Server 주소를 직접 설정하지 않은 Controller가 어떤 클러스터에 연결되는가? `GetConfigOrDie()`의 설정 탐색 순서 → `InClusterConfig()`의 환경변수와 파일 → TLS 서버 인증으로 이어졌다.
- **학습 전환점:** 인증서를 복사해도 CA 서명은 유효하다. `Certificate`에서 얻은 서버 공개키로 `CertificateVerify`의 이번 연결에 대한 서명을 검증하는 이유를 설명했다. 반대로 Bearer 토큰은 발급자가 서명하며, 제시자가 매번 개인키 소유를 증명하지 않는다.
- **책임:** ServiceAccount Controller의 기본 계정 유지, Admission의 Pod 명세 변경, kubelet의 TokenRequest와 파일 갱신, API Server의 발급·검증, client-go의 재읽기를 구분했다. 요청별 Context에 담긴 사용자 정보에서 마쳤다.
- **범위:** Kubernetes v1.31.2, controller-runtime v0.19.1, client-go v0.31.2, TLS 1.3 기준. 인증과 인가를 별도 글로 분리했다. mTLS 비교는 본문에서 제외했고 kubelet의 TLS Bootstrap·CSR·인증서 회전은 별도 주제 후보로 남긴다.

### 03. 인가와 RBAC — 발행 기록

- 시리즈 부제 표시 `ca9a60b`, 1·2편 주제 정리 `468e5c0`. 기존 URL을 유지하고 1~3편의 제목·부제·본문을 공개 페이지에서 확인했다.

- `_includes/controller/`의 `rbac-generation`, `rbac-resolution`, `rbac-cache`로 생성·탐색·갱신을 설명한다. 선택형 예시는 `rbac-scope`(조합), `authorization-attributes`(요청), `rbac-index`(캐시 후보), `rbac-binding`(Binding 위치), `authorizer-chain`(순서)이다. Namespace Index와 List-Watch는 Binding 탐색 비용을 설명하는 범위까지만 다뤘다. Reflector 재연결과 DeltaFIFO는 Informer 편으로 넘긴다.

- **요청 고정:** `system:serviceaccount:platform:model-controller`가 `POST /api/v1/namespaces/default/pods`로 `model-a`를 만든다. 계정의 `platform`과 대상의 `default`를 구분한다. 2편의 `request.UserFrom(ctx)`에서 출발해 `verb=create`, `apiGroup=""`, `resource=pods`, `namespace=default`가 인가 입력이 되는 경로를 따라간다.
- **배포 시점과 요청 시점 구분:** Kubebuilder RBAC 마커 → `controller-gen`이 생성한 규칙 → 별도로 준비한 ServiceAccount·Binding → 실제 배포 결과를 확인한다. 요청 시 API Server가 읽는 것은 Go 주석이 아니라 적용된 권한 규칙과 연결 정보다. Scaffold와 생성물, 배포 도구별 차이는 버전 고정 예제로 확인한다.
- **대표 비교:** 같은 ClusterRole과 같은 ServiceAccount를 두고 RoleBinding의 네임스페이스만 `default`에서 `platform`으로 바꾼다. 다른 권한 부여가 없다고 가정하고, RBAC의 규칙 불일치(`NoOpinion`)와 최종 거부를 구분한다. 모든 Authorizer를 동일한 깊이로 나열하지 않는다.
- **보충 범위:** Role/ClusterRole과 두 Binding의 적용 범위, 최소 권한, Authorizer의 Allow/Deny/NoOpinion을 우선한다. Node·Webhook·ABAC, Subresource와 Non-resource URL은 필요할 때만 비교한다. NodeRestriction은 Admission이다.
- **다음 경계:** Pod 생성 권한이 있다는 사실과 어떤 Pod 명세든 허용된다는 주장은 다르다. 구체적인 정책 검증은 4편으로 넘긴다.

### 04. Admission과 Validation — 발행 원고

- **시각화:** 전체 경로, Decoding 세부 흐름, Namespace 라벨별 Istio 호출 시퀀스, 단계별 거부 지점, LimitRanger의 두 호출은 본문 Mermaid로 설명한다. GPU 1·4·100개(`admission-gpu.html`), 명시적 거부와 시간 초과(`admission-failure.html`)는 선택형으로 비교한다.
- 3편의 `default/create-pods` RoleBinding으로 인가를 통과한 `model-a` 요청에서 시작한다. 같은 Pod 한 개의 GPU 요청량만 1개에서 100개로 바꿔 본문을 읽는 단계로 연결한다.

- GPU 요청 제한 사례로 Authorization의 경계를 설명한다. Controller는 요청자로만 등장하고, API Server에 요청이 도착한 시점부터 다룬다.
- Mutating/Validating 단계, ServiceAccount·LimitRanger·ResourceQuota 등 내장 플러그인과 외부 Webhook 구분.
- Istio의 Pod CREATE 자동 주입: WebhookConfiguration, Selector, AdmissionReview, JSON Patch. Deployment 템플릿과 실제 Pod 비교.
- 의존 서비스 장애, timeout, failurePolicy, 명시적 거부와 호출 실패, 재호출과 멱등성.
- 정책을 어디에 둘까? Pod 자체 검증과 CRD OpenAPI 스키마 검증, ValidatingAdmissionPolicy의 CEL과 Webhook을 구분한다.

### 05. API Versioning — 발행 원고

- **변경 이력:** 04 학습 중 `Hub()`와 `storage: true`가 같은 역할인지 헷갈렸던 지점에서 분리했다. 기존 08(CRD 버전 관리)과 09(클라이언트 REST 경로)를 새 05에 통합하려 했으나, 클라이언트 경로 결정은 API Server 흐름을 마친 뒤 Controller 편으로 넘긴다. 기존 05~07은 06~08로, 10~12는 09~11로 이동한다. 04의 디코딩은 역직렬화 → 기본값 적용 → 내부 타입 변환을 소개하고, GPU Request 기본값이 Admission에 전달되는 사례에 집중한다. HTTP 헤더 등 사례의 판단에 영향을 주지 않는 배경 설명은 생략한다. 타입 매핑과 버전 변환은 05에서 같은 객체를 여러 버전으로 읽고 쓰는 데 필요한 범위로, 저장 표현을 실제로 기록하는 과정은 06에서 다룬다.
- **대표 사례:** `Model/model-a`의 `v1alpha1`(`gpuCount`) → `v1beta1`(`gpu.count`) → `v1`(`resources.gpu.count`). 구버전 클라이언트가 CREATE한 객체를 신·구버전에서 GET한다. CREATE 응답과 GET의 실제 변환 지점, 캐시 여부를 구분해 시퀀스로 그린다. LIST/WATCH의 변환, UPDATE 왕복 시 신규 필드 유실과 보존도 살핀다.
- **서버의 객체 표현:** 이미 경로가 정해진 요청에서 시작한다. API Server의 Scheme, 내장 API의 External/Internal과 Defaulting·Conversion을 CRD 처리와 대조한다.
- **변환 구현:** 버전별 스키마와 `served`, 정확히 하나의 `storage`, `None`과 `Webhook`, `ConversionReview`의 목표 버전과 객체 배열, `AdmissionReview`와의 차이. API Server와 controller-runtime의 책임을 나눠 `Hub()`, `ConvertTo()`, `ConvertFrom()`을 따라간다. Hub와 Storage Version을 동일시하지 않는다.
- **운영 경계:** 변환 서버 장애가 읽기에 미치는 영향, `storage` 변경만으로 기존 레코드가 재작성되지 않는 이유, `status.storedVersions`, 마이그레이션과 구버전 제거 순서. 출발점: [CRD 버전 관리](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definition-versioning/), [Kubernetes v1.31.2 converter.go](https://github.com/kubernetes/kubernetes/blob/v1.31.2/staging/src/k8s.io/apiextensions-apiserver/pkg/apiserver/conversion/converter.go), [controller-runtime v0.19.1 convertViaHub()](https://github.com/kubernetes-sigs/controller-runtime/blob/v0.19.1/pkg/webhook/conversion/conversion.go#L123-L172).
- **06 시작점**은 두 Controller가 동시에 같은 이름의 객체를 생성하는 요청이다. 05에서 저장 버전으로 변환한 객체가 어떤 키에 기록되고, 어느 단계에서 한 요청이 `409 AlreadyExists`로 실패하는지 따라간다.

## 후속 학습과 회고

- **Controller 심화로 이동:** API Server 편을 마친 뒤 `r.Create()`의 Go 타입 → Scheme → GVK → Discovery와 RESTMapper → GVR·Scope → URL 결정 및 직렬화를 따라간다. `AddToScheme()`과 CRD 설치, 계층별 오류를 구분한다. 저장 전 Admission과 저장 후 Reconcile의 책임은 Model과 Pod의 별도 생성 요청, 라벨 적용 시점으로 비교한다.

- 추가 학습 후 순서 결정: List-Watch와 재연결, Reflector·Informer·Indexer, WorkQueue, Reconcile의 멱등성, OwnerReference·Finalizer, SSA 필드 소유권, Leader Election.
- 회고 후보: **HPA가 늘린 Pod 수를 Custom Controller가 다시 줄였던 이유**. Fake Exporter 테스트에서 관찰한 `3 → 5 → 3`, 과열 장치 격리와 대체 Pod 확보 목적, 기존 replicas 보존 수정에서 출발한다. 당시 Reconcile을 유발한 이벤트는 근거 없이 확정하지 않는다. 오래된 버전의 쓰기와 서로 다른 목표를 가진 제어 루프를 구분한다.
- 두 번째 회고 후보: ConfigMap 변경을 감지해 가속기 설정을 반영했던 구조. 기존 기고와 겹치지 않게 동기화와 장애 시 동작에 집중한다.
- Homelab 연결 후보: 동일 필드 동시 수정과 재시도, 쓰기 직후 캐시 읽기, 오토스케일링 전환 시 replicas 관리 주체. 결과는 프로젝트 글에만 기록한다.
