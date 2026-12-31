---
layout: post
category: projects
series: AI Homelab
series_order: 6
tags: [homelab, kubernetes, k3s, karpenter, aws, ec2, tailscale]
comments: false
title: "파드 하나를 배포하면 Karpenter가 EC2를 띄워 줄까?"
subtitle: "집에서 돌리는 K3s에 EC2 워커를 붙이고 비루트 파드를 실행하기까지"
share-description: "Pending 파드가 EC2 생성으로 이어지는 과정을 확인하고, 노드는 Ready인데 파드가 StartError로 실패한 원인을 umask에서 찾았다."
---

- [수동으로 워커를 붙였을 때]({% post_url 2026-11-23-ai-homelab-k3s-ec2-vxlan %})에는 EC2를 먼저 띄우고 K3s에 붙인 뒤 파드를 배포했다.
- 앞에서 Karpenter가 AWS 세션을 갱신하고 EC2를 조회하는 것까지 확인했다. 이번엔 테스트 시간에만 생성과 회수 권한을 열고 순서를 바꿨다. EC2가 한 대도 없는 상태에서 파드부터 배포했다.
- Karpenter가 EC2를 띄웠고 `kubectl get nodes`에도 새 노드가 보였다. 그런데 정작 EC2를 띄운 이유인 파드가 실행되지 않았다.

## 기존 노드에 자리가 있어도 EC2를 띄우려면?

- 작은 HTTP 서버 하나 정도는 미니 PC에도 띄울 수 있었다. 테스트를 위해 집에 있는 장비의 CPU를 다 쓸 필요는 없었다.
- 파드의 `nodeSelector`에 새 워커 풀을 지정했다. 기존 노드 중 조건에 맞는 노드가 없어서 파드가 `Pending` 상태가 됐다.
- 반대로 다른 파드가 테스트용 EC2에 올라오지 않도록 `NoSchedule` 테인트를 걸고 테스트 파드에 해당 `toleration`을 추가했다.

| 리소스 | 테스트 설정 |
| --- | --- |
| NodePool | 온디맨드 `t3.small`, 테스트용 테인트 |
| EC2NodeClass | 가입 도구를 넣은 Ubuntu AMI, 서울 리전의 서브넷과 보안 그룹, 인스턴스 프로필, 암호화한 gp3 8 GiB |
| 테스트 파드 | 워커 풀 선택, UID 65534, HTTP 8080 |

- 미니 PC는 K3s 서버, 라즈베리파이는 기존 워커다. K3s는 `v1.36.5+k3s1`, Karpenter는 Helm 차트 `1.15.1`과 컨트롤러 이미지 `1.15.5-ra1`을 썼다.
- 비용 때문에 NodePool 한도를 0으로 두고 시작했다. 파드를 제출한 뒤 CPU 2개, 메모리 2 GiB까지 열었다. EC2 한 대가 생성된 걸 확인하고 다시 0으로 내렸다.

```mermaid
sequenceDiagram
    accTitle: Karpenter가 미배치 파드를 보고 EC2를 만들면 워커가 집에 있는 K3s에 등록한다
    participant K as K3s
    participant C as Karpenter
    participant W as AWS와 EC2
    Note over K: 배치할 노드가 없음
    K-->>C: 미배치 파드 관찰
    C->>K: NodeClaim 생성
    C->>W: EC2 생성 요청
    W->>W: 워커가 Tailscale에 접속
    W->>K: K3s 에이전트 등록
    K-->>C: Node와 providerID 확인
    C->>K: 등록 대기 테인트 제거
    Note over K: 새 노드에 파드 배정
    W->>K: kubelet이 파드 상태 보고
```

## EC2는 어느 클러스터에 가입할지 어떻게 알까?

- 이제 EC2가 뜨면 워커는 자신에게 연결된 IAM 역할을 쓴다. K3s 가입은 부팅할 때 실행하도록 준비한 코드가 담당한다.

1. 인스턴스 ID와 가용 영역을 확인하고 AWS Secrets Manager에서 가입에 필요한 값을 읽는다.
2. Tailscale에 등록한 뒤 K3s 서버 IP로 가는 경로가 `tailscale0`인지 확인한다.
3. K3s 에이전트를 실행한다. 노드 IP에는 Tailscale IP를, Flannel 인터페이스에는 `tailscale0`을 지정한다.
4. kubelet의 `providerID`를 `aws:///<가용 영역>/<인스턴스 ID>` 형식으로 설정한다. 이 값으로 EC2와 K3s 노드, Karpenter가 만든 NodeClaim을 대조했다.

## 노드는 Ready인데 파드는 StartError

- 첫 시도에서 NodeClaim의 `Launched`, `Registered`, `Initialized`가 모두 참이었다.
- 파드는 그 노드에 배정됐는데 컨테이너가 `/bin/sh`를 실행하지 못했다.
- 파드를 UID 65534로 실행하고 있었다. 셸을 실행하려면 그 파일까지 가는 디렉터리도 통과할 수 있어야 한다. 그런데 이미지가 풀린 루트 디렉터리의 권한이 **`0700`**이었다.

### 가입 코드의 umask가 왜 컨테이너에 영향을 줬을까?

- 가입 과정에서 만든 파일을 다른 사용자가 읽지 못하게 `umask`를 `0077`로 설정했다.
- 가입 코드가 K3s를 실행할 때도 이 값이 그대로였다. K3s가 띄운 containerd까지 같은 값을 물려받았다.

| 새 디렉터리를 `0777`로 요청한 예 | 기존 | 변경 후 |
| --- | --- | --- |
| K3s 실행 시 umask | `0077` | `0022` |
| 생성 권한 | `0700` | `0755` |
| UID 65534의 디렉터리 통과 | 불가 | 가능 |

- 자격 정보를 준비할 때는 `0077`을 유지했다. 자격 파일용 메모리 디렉터리의 권한은 `0700`인지 검사했다.
- 가입 토큰은 익명 파이프로 넘겼다. **K3s를 실행하기 직전**에만 `umask`를 바꿨다.

```python
# 실행 시점만 남긴 예시
os.umask(0o077)
prepare_credentials()
os.umask(0o022)
os.execve(k3s, args, env)
```

- 첫 워커에서 파드를 다시 만들려고 삭제했더니 테스트 스크립트가 회수를 시작했다.
- 두 번째 워커는 같은 AMI로 띄웠다. 부팅할 때 기존 가입 코드와 수정본의 해시를 확인한 뒤 수정본을 실행했다.

## 파드를 배포하고 얼마나 걸렸을까?

| 재시험에서 관찰한 시점 | 파드 제출 후 |
| --- | ---: |
| 파드 제출 | 0초 |
| EC2 running 확인 | 18초 |
| 비루트 파드 Ready 확인 | 113초 |
| 클러스터 DNS 조회와 양방향 HTTP 완료 | 123초 |

- 두 번째에도 파드가 바로 실행되지는 않았다. Flannel이 `/run/flannel/subnet.env`를 만들기 전에 파드 네트워크 설정이 먼저 시작됐다. 이때는 kubelet이 재시도하면서 정상적으로 실행됐다.
- EC2 파드에서 `kubernetes.default.svc.cluster.local`을 조회했다. 미니 PC와 EC2 양쪽에서 상대 파드 IP의 8080 포트로 요청을 보내고 응답 본문까지 비교했다.
- **113초는 재시험 한 번의 관찰값**이다. EC2 부팅 시간 외에 노드 가입과 파드 기동 시간도 포함한다.

## 파드를 지우면 EC2도 내려갈까?

- 이번에는 자동 회수를 꺼 뒀다. 테스트 스크립트가 파드를 지운 뒤 NodeClaim도 명시적으로 삭제했다.
- Karpenter가 EC2를 종료했다. 볼륨과 네트워크 인터페이스가 사라졌고 K3s 노드와 Tailscale 기기 목록에서도 워커가 빠졌다.
- 테스트용 AMI와 스냅샷, 임시 IAM 정책도 정리했다. AWS 전체 청구액이 0원인지는 확인하지 않았다.
- 이번에는 배치할 수 없는 파드를 직접 만들었다. 다음에는 부하가 늘 때 HPA가 파드 수를 늘리고, 부하가 줄면 빈 노드까지 자동으로 회수되는지 확인해 보려고 한다.
