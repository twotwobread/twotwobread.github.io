---
layout: post
category: projects
series: AI Homelab
series_order: 4
date: 2026-11-23 00:00:00 +0900
tags: [homelab, kubernetes, k3s, aws, ec2, tailscale, flannel, networking]
comments: false
title: "EC2는 K3s에 붙었는데 파드끼리 왜 통신이 안 될까?"
subtitle: "Flannel VXLAN 패킷의 출발지와 목적지를 따라가 봤다"
share-description: "미니 PC에서는 응답 패킷의 출발지 허용 규칙을, 라즈베리파이에서는 LAN IP로 가는 경로를 수정했다."
---

- [집에서 구성한 K3s]({% post_url 2026-10-30-ai-homelab-infrastructure-design %})에 서울 리전의 EC2 한 대를 수동으로 붙였다.
- `kubectl get nodes`에서 EC2는 `Ready`였다. EC2에 파드도 떴다.
- 그런데 미니 PC에 띄운 파드로 HTTP 요청을 보내니 타임아웃이 났다. 반대로 보내도 마찬가지였다.

## 테스트 환경

| 노드 | 테스트 파드 | Flannel이 사용하는 주소 |
| --- | --- | --- |
| 미니 PC | `home` | 미니 PC LAN IP |
| Raspberry Pi | `pi` | Pi LAN IP |
| EC2 · Ubuntu 24.04 · `t4g.small` | `aws` | EC2 Tailscale IP |

- 워커 한 대를 붙이려고 AWS에 게이트웨이를 따로 두기엔 부담스러웠다. EC2를 Tailscale에 직접 등록했다.
- 미니 PC가 자기 LAN IP 하나를 `/32`로 광고했다. 경로를 승인하고 EC2에서 수락한 뒤 TCP 6443으로 K3s API에 접근할 수 있게 했다.
- 서버와 같은 버전의 K3s 에이전트를 단기 토큰으로 등록했다. EC2에 `NoSchedule` 테인트를 걸고 테스트 파드에만 해당 `toleration`을 넣었다.
- BusyBox HTTP 파드 세 개를 `nodeSelector`로 각 노드에 고정했다. 서비스 주소를 거치지 않고 상대 파드 IP로 요청했다.

## TCP 6443으로 노드가 붙었는데 왜 UDP 8472를 봐야 할까?

- 6443은 EC2가 K3s API에 연결할 때 쓴 포트다.
- 노드가 다른 파드끼리 통신할 때는 Flannel이 설정한 VXLAN 경로를 쓴다. 이 환경에서 노드 사이를 오가는 패킷의 목적지 포트는 UDP 8472였다.

```mermaid
sequenceDiagram
    accTitle: EC2의 SYN은 미니 PC에 도착했지만 미니 PC에서 보낸 SYN-ACK은 EC2에서 보이지 않았다
    participant A as EC2 · aws
    participant H as 미니 PC · home
    A->>H: SYN · EC2 Tailscale IP → LAN IP
    H--xA: SYN-ACK · LAN IP → EC2 Tailscale IP
    Note over A,H: 미니 PC LAN IP를 출발지로 허용
    A->>H: SYN
    H-->>A: SYN-ACK
    A->>H: ACK
    A->>H: HTTP 요청
    H-->>A: HTTP 응답
```

- 그림의 TCP 플래그는 안쪽 패킷에, IP는 바깥쪽 VXLAN 패킷에 해당한다. 변경 전에는 양쪽에서 패킷을 캡처했고, 변경 후 흐름은 성공한 HTTP 요청을 단순화했다.

### 미니 PC에서 보낸 응답은 어디로 갔을까?

1. EC2에서 보낸 SYN은 미니 PC에 도착했다. `home`이 SYN-ACK을 보냈지만 EC2에서는 이 응답을 감싼 VXLAN 패킷이 보이지 않았다.
2. 미니 PC에서 출발지 IP만 바꿔 비교용 UDP 패킷을 보냈다. Tailscale IP로 보낸 것만 EC2에 도착했다.
3. 접근 정책의 `minipc`는 미니 PC의 **Tailscale IP**였다. 정작 응답 패킷의 출발지는 **LAN IP**였다.
4. EC2로 향하는 UDP 8472 규칙의 `src`에 `minipc-lan`을 추가했다. EC2의 `tailscale0`에서 응답이 보였고 양방향 HTTP와 클러스터 DNS 조회가 성공했다.

### Pi는 같은 규칙을 추가해도 왜 안 됐을까?

- 노트북에서 Pi의 Tailscale IP로 SSH 접속이 됐다. Pi의 LAN IP와 EC2 사이에 UDP 8472도 양방향으로 허용했다.
- 그런데 EC2에서 목적지별로 `ip route get` 결과를 비교해 보니 출력 장치가 달랐다.

| EC2에서 조회한 목적지 | 변경 전 | 변경 후 |
| --- | --- | --- |
| 미니 PC LAN IP | `tailscale0` | `tailscale0` |
| Pi LAN IP | `ens5` | `tailscale0` |

- Pi도 자신의 LAN IP를 `/32`로 광고하고 경로를 승인했다. EC2에서 경로가 바뀐 뒤 `pi`와 `aws` 사이의 HTTP도 양방향으로 성공했다.
- 미니 PC는 **어떤 출발지를 허용했는지**, Pi는 **목적지로 갈 경로가 있는지**가 문제였다. 두 경우 모두 Flannel 설정은 그대로 뒀다.

## 실제로 적용한 규칙

- 이번 실험에 필요한 Tailscale 정책만 발췌했다. 주소는 자리표시자로 바꿨다.
- 아래 `grants`와 별도로 각 LAN 주소에 대한 경로 광고와 승인, 수락이 필요하다.

```json
{
  "hosts": {
    "minipc": "<MINIPC_TAILSCALE_IP>",
    "minipc-lan": "<MINIPC_LAN_IP>",
    "homelab-pi-lan": "<PI_LAN_IP>"
  },
  "tagOwners": {
    "tag:k3s-worker": ["autogroup:owner"]
  },
  "grants": [
    {
      "src": ["tag:k3s-worker"],
      "dst": ["minipc-lan"],
      "ip": ["tcp:6443", "udp:8472"]
    },
    {
      "src": ["minipc", "minipc-lan", "homelab-pi-lan"],
      "dst": ["tag:k3s-worker"],
      "ip": ["udp:8472"]
    },
    {
      "src": ["tag:k3s-worker"],
      "dst": ["homelab-pi-lan"],
      "ip": ["udp:8472"]
    }
  ]
}
```

## 파드 IP가 노드 IP로 감싸지는 과정

- 미니 PC에서 EC2로 요청하면 커널은 먼저 목적지 파드 IP를 보고 `flannel.1`을 선택한다. Flannel이 미리 등록해 놓은 경로다.
- VXLAN으로 감싼 다음엔 바깥쪽 목적지인 EC2의 Tailscale IP를 보고 출력 장치를 선택한다.
- 아래 애니메이션은 이 과정을 가상 주소로 재구성한 예시다.

<iframe src="{{ '/assets/html/flannel-packet.html' | relative_url }}" title="Flannel 경로 등록과 VXLAN 파드 패킷 전달 애니메이션" loading="lazy" sandbox="allow-scripts" style="display: block; width: 100%; height: 900px; border: 1px solid #d5dde3; border-radius: 12px;"></iframe>

- [실험 기록](https://github.com/twotwobread/homelab-infra/pull/12)에 정책 변경 전후의 결과를 남겼다. 이번에 직접 처리한 EC2 생성과 노드 가입을 다음엔 Karpenter에 맡겨 보려고 한다.
