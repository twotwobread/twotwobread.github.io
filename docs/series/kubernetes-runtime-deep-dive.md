# Kubernetes Runtime Deep Dive (가제)

상태: 기획. 아래 실험과 소스 분석은 아직 수행하지 않았다. 이 파일은 발행하지 않고 계획과 진행 상황을 관리한다. 학습 글은 `category: learning`, 독립적인 Exporter 구현기는 `category: projects`로 분리한다.

[시각화 기준](../writing/visuals.md)과 [Controller 시리즈의 사례](kubernetes-controller-deep-dive.md#시각-자료-참고)를 참고한다.

## 출발점과 도착점

**장치를 사용하는 호스트 PID를 알고 있다면, 그 프로세스가 속한 Kubernetes Pod를 어떻게 찾을 수 있을까?**

과거 NPU Prometheus Exporter 작업에서는 장치를 사용 중인 프로세스의 Linux cgroup에서 컨테이너 ID를 추출하고 Kubernetes API로 조회한 컨테이너 ID와 대조했다. 장치별 사용 Pod를 표시하고, 모델별로 형식이 다른 온도와 전력 값을 °C와 W로 통일했다. 이것이 회고의 출발점이다.

이번 학습에서는 NVIDIA GPU를 이용해 별도의 예제를 만든다. NPU에서 실제로 구현했던 내용과 GPU에서 새로 실험한 결과는 구분한다. 장치를 **할당받은** 컨테이너와 측정 시점에 장치를 **사용 중인** 프로세스가 항상 일치한다고 가정하지 않는다.

Controller 시리즈는 API 요청 처리와 상태 조정에 집중한다. Deployment 생성부터 컨테이너 실행까지의 과정은 이 시리즈에서 다룬다. 먼저 Pod에서 Linux 프로세스까지 내려가고, 이후 장치에서 관찰한 PID로부터 다시 Pod를 찾는다.

## 잠정 목차

각 항목은 하나의 질문이다. 검증 결과와 분량에 따라 합치거나 분리한다.

### Part 1. Deployment에서 실행 중인 프로세스까지

- [ ] 01. Deployment를 생성하면 어떤 일이 일어날까? — Deployment, ReplicaSet, Pod, Scheduler Binding, `spec.nodeName`
- [ ] 02. kubelet은 자신에게 할당된 Pod를 어떻게 발견하고 실행 상태를 관리할까? — List-Watch, Pod Worker, SyncPod, Status
- [ ] 03. CRI, containerd, shim, runc는 각각 무엇을 할까? — Pod Sandbox, OCI, 컨테이너 생성과 시작

### Part 2. 컨테이너와 Linux 커널

- [ ] 04. 컨테이너는 일반 프로세스와 무엇이 다를까? — namespace, cgroup, capabilities
- [ ] 05. 같은 프로세스의 PID가 호스트와 컨테이너에서 왜 다를까? — PID namespace, `/proc`, `NSpid`
- [ ] 06. Pod의 CPU·메모리 설정은 어떻게 적용될까? — requests/limits, QoS, cgroup v1/v2, systemd/cgroupfs
- [ ] 07. User Space와 Kernel Space를 왜 분리할까? — 권한, 메모리 보호, 시스템 콜과 문맥 교환의 차이
- [ ] 08. 일반 프로그램은 장치 드라이버에 어떻게 요청할까? — 문자 장치, major/minor, `open`, `ioctl`, `mmap`, file_operations

### Part 3. NVIDIA GPU 소프트웨어 구조

- [ ] 09. `nvidia-smi`는 GPU 상태를 어떻게 알아낼까? — NVML 초기화, 장치 핸들, 온도·전력·프로세스 조회
- [ ] 10. NVML 호출은 어떤 경로로 커널 드라이버에 도달할까? — `/dev/nvidia*`, 시스템 콜 추적, 드라이버와 펌웨어 경계
- [ ] 11. CPU와 GPU는 데이터를 어떻게 주고받을까? — 주소 공간, DMA, IOMMU, Unified Memory
- [ ] 12. GPU 연산마다 커널 진입이 필요할까? — CUDA 작업 제출과 NVML 관리 API 구분, 매핑과 큐

### Part 4. Kubernetes와 가속기 할당

- [ ] 13. Kubernetes가 GPU를 인식하고 할당하는 과정은? — Extended Resource, Scheduler와 kubelet의 역할
- [ ] 14. 컨테이너 안에서 GPU와 라이브러리가 보이는 이유는? — NVIDIA Container Toolkit, CDI, 장치 접근 권한
- [ ] 15. Device Plugin과 DRA는 무엇이 다를까? — 지원 버전, 할당 단위와 수명, 관측 가능한 정보

### Part 5. 프로세스에서 다시 Pod로

- [ ] 16. GPU 사용 프로세스는 어느 Pod에 속할까? — 호스트 PID, cgroup, 컨테이너 ID, Pod UID 대조
- [ ] 17. Go로 GPU Prometheus Exporter 구현하기 — NVML, Pod 인덱스, 메트릭 단위, 레이블 수와 수집 비용
- [ ] 18. NPU Exporter 개발 경험 회고 — 당시 접근의 전제와 한계, GPU 검증 결과, 오늘 다시 설계한다면

## 검증 계획

| 단계 | 직접 관찰할 것 | 구분할 조건 |
|---|---|---|
| Pod → 프로세스 | OwnerReference, Binding 결과, CRI의 컨테이너 ID, 호스트 PID | 컨테이너 재시작과 Pod 재생성, 이름과 UID |
| 프로세스 → cgroup | `/proc/<pid>/status`, `/proc/<pid>/cgroup`, namespace 링크 | 호스트/컨테이너 관점, PID 재사용, cgroup 경로 형식 |
| GPU → 프로세스 | `nvidia-smi`, 최소 NVML 프로그램의 초기화·반복 조회를 `strace`로 비교 | 라이브러리 호출과 시스템 콜을 1:1로 단정하지 않기. 비공개 구현은 관찰 범위 명시 |
| 프로세스 → Pod | GPU PID에서 추출한 ID와 Pod Status 대조, 가능하면 kubelet PodResources API와 비교 | 할당과 실제 사용, 유휴 GPU, 다중 컨테이너, 공유 GPU, 조회 중 종료, 매핑 실패 |
| Exporter | 직접 조회와 캐시 사용 시 API 요청 수, 매핑 지연 및 오류, 시계열 수 | 인덱스 갱신 지연, 장치 단위 전력·온도를 특정 Pod의 사용량으로 오인하지 않기 |

실험마다 Kubernetes, 커널, 컨테이너 런타임, cgroup, GPU 모델·드라이버, NVML 및 Toolkit 버전을 기록한다. 공개 예제에는 독립적인 코드와 익명화된 관찰 결과만 사용한다.

## 조사 시작점

- [Kubernetes CRI](https://kubernetes.io/docs/concepts/architecture/cri/), [Device Plugins 및 PodResources](https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/device-plugins/)
- [Linux cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html), [ioctl](https://man7.org/linux/man-pages/man2/ioctl.2.html)
- [NVML API](https://docs.nvidia.com/deploy/nvml-api/), [go-nvml](https://github.com/NVIDIA/go-nvml), [NVIDIA Open GPU Kernel Modules](https://github.com/NVIDIA/open-gpu-kernel-modules), [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/)
