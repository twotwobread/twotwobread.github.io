---
layout: post
category: projects
series: AI Homelab
series_order: 4
share-description: "로컬 K3s 클러스터에 AWS EC2 워커를 연결하고 노드 조인과 Flannel VXLAN을 통한 파드 간 통신 경로를 확인합니다."
title: "AI Homelab: Homelab 클러스터와 AWS EC2 워커 연결 테스트"
subtitle: "노드 조인이 가능할지와 통신 여부 테스트"
date: 2026-11-23 00:00:00 +0900
tags: [homelab, kubernetes, k3s, aws, ec2, tailscale, flannel, networking]
comments: false
---

[이전 글]({% post_url 2026-10-30-ai-homelab-infrastructure-design %})에서 집에 있는 미니 PC와 Raspberry Pi를 이용해서 K3s 클러스터를 구성하고 인프라 셋업을 진행했다.

이제 하고 싶은 건 GPU 리소스가 필요할 때 AWS EC2를 만들고, 기존 클러스터에 조인시켜서 클러스터를 확장하는 것이다. 이걸 위해 Karpenter를 활용하려고 하는데, 그 전에 수동으로라도 이 구성이 되는지 확인할 필요가 있었다. 홈랩 클러스터를 인터넷에 공개하지 않은 상태에서 EC2가 조인할 수 있는지, EC2에 테스트 파드가 뜨는지, 그리고 집에 있는 다른 노드의 파드와 통신할 수 있는지를 확인해 봤다. 이번에는 GPU 대신 CPU 인스턴스 한 대를 사용했다.


## 목표: 기존 클러스터에 클라우드 워커 한 대 추가하기

원래는 AWS에 공유 게이트웨이를 두고 워커 트래픽을 전달하려고 했다. 그런데 테스트용 워커 한 대를 붙이려고 게이트웨이까지 운영하면 배보다 배꼽이 크겠다는 생각이 들어서, EC2 워커를 Tailscale에 직접 등록하는 방식으로 바꿨다.

여기서 중요했던 건 **Tailscale에 등록했다고 해서 Flannel이 무조건 Tailscale 주소를 쓰는 건 아니라는 점**이었다. 집에 있는 미니 PC와 Pi는 Flannel에 기존 LAN 주소를 그대로 쓰고, 새 EC2 워커의 Flannel은 Tailscale 주소를 쓴다. 최종 구성은 아래와 같다.

```text
하나의 K3s 클러스터

  미니 PC                      Raspberry Pi
  control-plane                worker
  파드 home                    파드 pi
  Flannel: 미니 PC LAN 주소     Flannel: Pi LAN 주소
        ↕                            ↕
        └──── Tailscale 경로 ─────────┘
                       ↕
                  서울 EC2 worker
                  파드 aws
                  Flannel: EC2 Tailscale 주소

API 연결: EC2 → 미니 PC LAN 주소, TCP 6443
파드 통신용 VXLAN: 각 노드의 Flannel 주소 사이, UDP 8472
```

## 트러블: 노드 조인은 성공했으나 파드 간 통신이 실패함
서울 리전에 Ubuntu 24.04 기반의 `t4g.small` CPU 인스턴스를 준비하고, Tailscale에 `tag:k3s-worker`를 붙여 등록했다. EC2에서 미니 PC의 LAN 주소로 갈 수 있도록 미니 PC가 자기 LAN IP 한 개를 `/32`로 광고했고, 승인된 경로를 EC2에서 수락했다. Tailscale 접근 정책에서는 워커 태그가 미니 PC LAN 주소의 K3s API에 접근하도록 허용했다. 노드 조인에 필요한 부분만 떼어 쓰면 아래와 같다. `minipc-lan`은 미니 PC LAN IP의 별칭이다.

```json
{
  "src": ["tag:k3s-worker"],
  "dst": ["minipc-lan"],
  "ip": ["tcp:6443"]
}
```

K3s 에이전트는 서버와 같은 버전을 사용했고, 단기 부트스트랩 토큰으로 등록했다. 일반 파드가 테스트용 EC2에 올라가지 않도록 `NoSchedule` 테인트를 걸고, 테스트 파드에만 해당 테인트를 허용하는 `toleration`을 넣었다.

노드가 `Ready`가 된 뒤 BusyBox HTTP 파드를 미니 PC(`home`), Pi(`pi`), EC2(`aws`)에 각각 배치했다. `kubernetes.io/hostname`을 `nodeSelector`로 지정해서 각 파드가 원하는 노드에 뜨도록 했다. 한 파드 안에서 `wget -T 5 -qO-`로 상대 **Pod IP의 TCP 8080**에 직접 요청했고, 성공하면 상대 **파드 이름**이 응답 본문으로 돌아오게 했다. Pod IP를 직접 쓴 건 DNS 문제와 파드 간 연결 문제를 나눠서 보기 위해서다. 처음 미니 PC와 EC2 사이의 테스트 결과는 아래와 같다.

| 확인 항목 | 초기 결과 |
| --- | --- |
| EC2 → K3s API 연결 및 수동 조인 | 성공 |
| `home` → `aws` 직접 HTTP | 타임아웃 |
| `aws` → `home` 직접 HTTP | 타임아웃 |
| `aws`의 클러스터 DNS 조회 | 타임아웃 |

노드 조인은 됐는데 파드 간 통신은 안 됐다. EC2가 조인할 때 접근한 건 미니 PC의 K3s API(`TCP 6443`)다. 반면 이번 K3s에서 사용한 **Flannel의 VXLAN 백엔드**는 다른 노드로 파드 패킷을 보낼 때 VXLAN으로 감싸서 상대 노드의 **UDP 8472**로 보낸다. 테스트에 사용한 `TCP 8080`은 그 안쪽에 들어가는 파드의 HTTP 포트다.

그래서 API 접근 규칙과 별도로 Tailscale 정책에 `udp:8472`를 허용하는 grant를 추가했다. 그런데도 HTTP 요청은 양방향 모두 타임아웃이었다. 포트만 열어서는 설명이 안 돼서, Flannel이 어떤 주소로 패킷을 만들어 보내는지부터 살펴봤다.

### Flannel 패킷 경로 확인

아래 애니메이션을 재생해보면 Flannel의 경로 등록부터 Pod 패킷의 VXLAN 캡슐화와 목적지 전달까지 볼 수 있다. 주소와 파드 배치는 문서용 주소 대역을 사용한 가상 예시이며, 실제 실험의 패킷 캡처를 재생하는 것은 아니다.

<iframe src="{{ '/assets/html/flannel-packet.html' | relative_url }}" title="Flannel 경로 등록과 VXLAN 파드 패킷 전달 애니메이션" loading="lazy" sandbox="allow-scripts" style="display: block; width: 100%; height: 900px; border: 1px solid #d5dde3; border-radius: 12px;"></iframe>

위 애니메이션을 기반으로 미니 PC의 파드에서 EC2 파드로 가는 패킷 경로를 살펴보자.

1. **Flannel이 경로를 미리 등록한다.** EC2가 클러스터에 조인하면 컨트롤 플레인이 EC2에 파드 IP 대역(`PodCIDR`)을 할당한다. EC2의 Flannel은 VXLAN 터널 주소와 장치의 MAC 주소를 `Node` 객체의 어노테이션에 기록한다. 미니 PC의 Flannel은 K8s API에서 이 정보를 읽고, EC2의 파드 대역으로 가는 패킷을 `flannel.1`로 보내도록 커널에 경로와 터널 상대 정보를 등록한다. Flannel 데몬이 패킷을 하나씩 전달하는 게 아니라, 커널이 등록된 정보를 보고 전달한다.
2. **파드의 패킷이 미니 PC의 `flannel.1`까지 간다.** 출발 파드는 목적지 Pod IP가 로컬 대역 밖이므로 패킷을 기본 게이트웨이로 보낸다. 패킷은 파드의 `eth0`에서 가상 랜선인 `veth`를 지나 노드의 브리지 `cni0`에 도착한다. 미니 PC 커널이 목적지 Pod IP를 조회하면 EC2의 파드 대역에 해당하는 경로가 선택되고, 그 경로의 출력 장치가 `flannel.1`이다.
3. **VXLAN으로 감싸면 노드 주소를 보고 길을 고른다.** 커널은 Flannel이 등록한 이웃 정보와 VXLAN 전달표(FDB)를 이용해서 상대 VXLAN 장치의 MAC과 터널 목적지 IP를 찾는다. 파드 패킷이 담긴 이더넷 프레임을 VXLAN으로 감싸 UDP 목적지 포트 8472로 보낸다. 안쪽의 출발지와 목적지는 여전히 두 파드의 IP지만, 바깥쪽은 **미니 PC LAN IP → EC2 Tailscale IP**다. `flannel.1`까지는 Pod IP를 봤고, 그다음부터는 **바깥쪽 목적지인 노드 주소**로 어느 인터페이스를 탈지 결정한다.
4. **EC2가 VXLAN을 풀고 로컬 파드로 전달한다.** EC2 커널은 안쪽의 목적지 Pod IP가 자기 노드의 `cni0`에 연결된 대역임을 확인한다. 목적지 파드의 MAC을 모르면 ARP로 알아낸 뒤, 브리지가 해당 파드에 연결된 `veth`를 통해 패킷을 전달한다.

그림은 한 방향만 보여주지만, HTTP가 되려면 응답도 반대 방향으로 같은 과정을 거쳐야 한다. 그래서 `flannel.1` 경로가 있는지만 확인하지 않고, **VXLAN으로 감싼 뒤 실제로 어떤 주소를 쓰는지, 그 주소로 패킷이 왕복할 수 있는지**를 따로 살펴봤다.

### 첫 번째 원인: 미니 PC의 실제 VXLAN 출발지가 허용 규칙에 없었다

미니 PC와 EC2 양쪽에서 패킷을 관찰했다. `aws` 파드에서 `home` 파드로 HTTP 요청을 보내니 EC2에서 보낸 VXLAN 패킷이 미니 PC에 도착했고, `home`이 TCP `SYN-ACK`을 보내는 것까지 보였다. 그런데 EC2에서는 그 응답을 담은 VXLAN 패킷이 보이지 않았다. **EC2가 보낸 연결 요청은 도착했지만, 응답이 돌아오지 않아 TCP 연결 자체가 성립하지 않은 상태**였다.

| 방향 | 안쪽 TCP 패킷 | 바깥쪽 VXLAN 주소 (UDP 목적지 8472) |
| --- | --- | --- |
| EC2 → 미니 PC | `aws → home`의 `SYN` | EC2 Tailscale IP → 미니 PC LAN IP |
| 미니 PC → EC2 | `home → aws`의 `SYN-ACK` | 미니 PC LAN IP → EC2 Tailscale IP |

가는 방향에서는 EC2에 **미니 PC LAN IP로 가는 Tailscale 경로**가 이미 있었고, 그 방향의 UDP 8472도 허용돼 있었다. Tailscale을 탔다고 해서 목적지가 미니 PC의 Tailscale IP로 바뀌는 건 아니다. EC2 Flannel이 출발지로 쓰는 주소가 Tailscale IP이고, 상대 Flannel의 목적지 주소는 미니 PC의 LAN IP였다.

돌아오는 방향에서는 미니 PC가 `SYN-ACK`을 별도의 VXLAN UDP 패킷으로 감싼다. 안쪽에서는 TCP 연결에 대한 응답이지만, Tailscale 정책에 맞춰야 하는 건 **바깥쪽의 실제 출발지인 미니 PC LAN IP**였다. 정책의 `minipc` 별칭은 미니 PC의 Tailscale IP만 가리키기 때문에, 같은 장비에서 보내도 LAN IP를 출발지로 쓰는 패킷까지 허용하는 건 아니었다.

이 차이를 확인하려고 미니 PC에서 EC2로 비교용 UDP를 보내면서 출발지 주소를 바꿔봤다. Tailscale IP로 보낸 패킷만 EC2에 도착했다. EC2 워커를 향하는 `udp:8472` grant의 `src`에 `minipc-lan`을 추가한 뒤에는 EC2의 `tailscale0`에서 **미니 PC LAN IP를 출발지로 하는 VXLAN**이 보였고, 같은 `home`과 `aws` 사이의 HTTP도 양방향으로 성공했다. EC2 파드의 클러스터 DNS 조회도 성공했다. LAN IP 자체가 문제가 아니라 **허용한 출발지와 실제 패킷의 출발지가 달랐던 것**이다.

### 두 번째 원인: Pi의 LAN IP로 가는 Tailscale 경로가 없었다

Pi에도 Tailscale을 설치했고, 관리 노트북에서 Pi의 Tailscale IP로 SSH가 되는 것까지 확인했다. 그런데 Pi LAN IP와 EC2 워커 사이에 UDP 8472를 양방향으로 허용한 뒤에도 `pi`와 `aws` 사이의 HTTP는 타임아웃이었다.

EC2에서 목적지별 경로를 조회해 보니 미니 PC의 LAN IP는 `tailscale0`을 타는데, **Pi의 LAN IP는 `ens5`**로 나가고 있었다. Pi의 Tailscale IP로 SSH가 되는 것과 Pi의 LAN IP를 목적지로 하는 VXLAN이 Tailscale을 타는 것은 다른 얘기였다.

Pi도 자기 LAN IP 한 개를 `/32`로 광고하고 해당 경로를 승인하도록 수정했다. 승인된 경로를 수락하는 EC2에서 다시 조회하니 Pi LAN IP의 출력 인터페이스가 `tailscale0`으로 바뀌었고, 같은 `pi`와 `aws` 사이의 HTTP가 양방향으로 성공했다. 미니 PC에서는 **출발지 허용 정책**을 고쳤고, Pi에서는 정책을 허용한 뒤에도 빠져 있던 **목적지 경로**를 추가했다. 두 경우 모두 Flannel 설정은 바꾸지 않았다.

### 최종 Tailscale 접근 정책

아래는 최종 설정에서 **이번 테스트에 관련된 부분**을 골라 정리한 예시다. 실제 IP는 자리표시자로 바꿨고, SSH나 EC2 워커끼리의 규칙은 생략했다.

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

첫 번째 grant는 **EC2 → 미니 PC LAN IP** 방향으로 API와 VXLAN을 허용한다. 두 번째 grant에서 미니 PC의 응답을 통과시킨 변경은 `src`에 **`minipc-lan`을 추가한 것**이다. 세 번째 grant는 **EC2 → Pi LAN IP** 방향의 VXLAN을 허용한다. 이 규칙은 패킷을 **보내도 된다**는 뜻이지, Pi의 LAN IP로 가는 **경로를 만들어 준다**는 뜻은 아니다. `/32` 경로의 광고·승인·수락은 별도로 필요하다.

## 최종 테스트 결과

| 항목 | 결과 |
| --- | --- |
| 서울 CPU EC2의 기존 K3s 수동 조인 | 성공 |
| 미니 PC ↔ EC2 Pod IP 직접 HTTP | 양방향 성공 |
| Pi ↔ EC2 Pod IP 직접 HTTP | 양방향 성공 |
| EC2 파드의 클러스터 DNS 조회 | 성공 |

최종적으로는 미니 PC와 Pi가 각각 자기 LAN IP 한 개를 `/32`로 광고하고, EC2가 승인된 경로를 수락하는 구성으로 맞췄다. Tailscale grant에서는 각 LAN IP와 EC2 워커 태그 사이의 UDP 8472를 양방향으로 허용했다.

## 마무리

이번 테스트에서 확인한 건 **CPU EC2 한 대를 집의 K3s에 수동으로 붙이고, 두 홈랩 노드와 파드 간 통신을 할 수 있다**는 점이다. 노드가 `Ready`라고 해서 실제 워크로드가 통신할 수 있는 건 아니었다. 파드 간 통신을 확인할 때는 VXLAN이 쓰는 바깥쪽 주소를 기준으로 **길이 있는지**와 **그 길로 보내는 패킷이 허용되는지**를 따로 봐야 했다.

다음에는 이번에 수동으로 한 `EC2 생성 → Tailscale 기기 등록 → K3s 조인` 과정을 Karpenter와 어떻게 연결할지 테스트해 보려고 한다. 워커 자동 생성과 회수, GPU 워크로드, 여러 EC2 워커 간 통신은 이번 실험에서는 확인하지 않았다.

실험 결과와 정책 변경 전후의 관찰 내용은 [홈랩 인프라 검증 기록 PR](https://github.com/twotwobread/homelab-infra/pull/12)에 정리해 뒀다.