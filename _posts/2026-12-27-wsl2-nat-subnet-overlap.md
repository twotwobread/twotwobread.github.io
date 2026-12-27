---
layout: post
category: learning
title: "스타벅스에만 가면 왜 WSL2에서 인터넷이 안 될까?"
subtitle: "OAuth 인증 실패에서 시작해 기본 경로만으로 설명되지 않는 WinNAT의 주소 중첩 문제까지"
share-description: "같은 Wi-Fi에서 Windows만 TCP 연결에 성공했다. 목적지 경로 대신 Windows가 출발지로 쓰는 주소를 WSL NAT 대역과 비교해 원인을 좁힌 과정을 정리했다."
tags: [wsl2, windows, linux, networking, nat, tailscale, troubleshooting]
comments: false
---

스타벅스에서 노트북을 켜고 평소처럼 WSL에서 `pi`를 실행했다. 그런데 OpenAI 인증 정보를 갱신하지 못했다는 에러가 발생했다.

```text
Error: OAuth refresh failed for openai: fetch failed
```

인증 정보가 만료됐나 싶어 로그아웃했다. 이번에는 로그인도 할 수 없었다.

```text
Logged out of OpenAI
Error: Failed to login to OpenAI Codex: fetch failed
```

Pi의 문제인지 확인하려고 Codex CLI를 실행했는데 `workspace routing discovery timed out`이라는 에러가 발생했다. 두 클라이언트 모두 OpenAI 계정을 사용하고 있어 인증 서버의 장애를 의심했다. 그런데 같은 노트북에서 Windows의 Chrome으로 ChatGPT에 접속했을 때는 별다른 문제가 없었다.

당시 [Pi를 실행하던 개발 환경]({% post_url 2026-11-09-pi-paseo-tailscale-multi-device-development %})은 다음과 같다.

| 구성 요소 | 버전 및 설정 |
|---|---|
| Windows | 10 22H2 (빌드 `10.0.19045.6466`) |
| WSL | `3.0.5.0` · WSL2 |
| Linux 배포판 | Ubuntu |
| Linux 커널 | `6.18.58.1-1` |
| WSL 네트워크 모드 | NAT |

주소를 비교할 수 있도록 당시 Wi-Fi와 WSL의 사설 IP는 그대로 사용했다. 개인 장비와 홈랩의 식별 정보는 생략하거나 예시로 바꿨다.

## OpenAI에만 접속할 수 없는 걸까?

[OpenAI 상태 페이지](https://status.openai.com/)에는 당시 진행 중인 장애가 보이지 않았다. Pi 로그를 다시 읽어보니 인증 에러 외에도 눈에 띄는 부분이 있었다.

```text
google-calendar:
  MCP request timed out after 60000ms

notion:
  fetch failed
```

Pi를 거치지 않고 WSL에서 직접 HTTPS 요청을 보내봤다. 인증 없이 요청해서 `401 Unauthorized`가 오더라도 HTTP 응답을 받을 수 있다는 건 확인할 수 있었다.

```bash
for host in auth.openai.com chatgpt.com api.openai.com api.notion.com google.com
do
    echo "=== $host ==="
    curl -IsS --max-time 5 "https://$host" | head -1
done
```

다섯 곳 모두 5초 안에 응답을 받지 못했다. OpenAI 인증 정보가 잘못됐다고 해서 Google과 Notion까지 타임아웃될 이유는 없었다. WSL에서 외부로 나가는 공통 경로를 확인하기로 했다.

## 같은 Wi-Fi에서 같은 IP와 포트에 연결해봤다

공용 Wi-Fi에서 외부 통신을 제한하는 건 아닐까? Windows에서 브라우저가 동작하기는 했지만, 브라우저와 CLI가 같은 IP에 같은 방식으로 연결했다는 보장은 없었다. 그래서 양쪽에서 `1.1.1.1`의 TCP 443 포트에 연결해봤다.

Windows PowerShell에서는 연결에 사용한 인터페이스와 출발지 IP도 확인할 수 있었다.

```powershell
Test-NetConnection 1.1.1.1 -Port 443
```

```text
RemoteAddress    : 1.1.1.1
RemotePort       : 443
InterfaceAlias   : Wi-Fi
SourceAddress    : 172.30.50.162
TcpTestSucceeded : True
```

WSL에서는 `curl`이 어느 단계까지 진행하는지 보기 위해 `-v` 옵션을 줬다.

```bash
curl -4 -Iv --connect-timeout 5 https://1.1.1.1
```

```text
* Trying 1.1.1.1:443...
* Connection timed out after 5002 milliseconds
```

Windows는 연결에 성공했지만 WSL은 TCP 연결을 완료하지 못했다. 적어도 이 Wi-Fi에서 `1.1.1.1:443`으로 나가는 통신을 일괄적으로 차단하고 있지는 않았다.

### DNS 설정을 바꾸지 않은 이유

IP를 직접 지정해도 실패했으니 DNS만으로는 증상을 설명할 수 없었다. 앞에서 도메인으로 요청했을 때도 같은 단계에서 멈췄는지 확인했다.

```bash
curl -4 -Iv --connect-timeout 5 https://google.com
```

```text
* Host google.com:443 was resolved.
* Trying 142.251.119.100:443...
* Trying 142.251.119.102:443...
...
* Connection timed out after 5002 milliseconds
```

`was resolved`에서 이미 IP를 얻었다. 이후 `Trying`에서 멈춘 건 IP를 직접 지정했을 때와 같았다. [curl의 연결 시간 제한](https://curl.se/docs/manpage.html#--connect-timeout)에는 이름 조회와 TLS 협상도 포함되기 때문에 타임아웃 자체보다 **직전에 어떤 작업을 하고 있었는지**가 중요했다.

이름 조회에는 캐시나 Windows 쪽 DNS 프록시를 이용할 수도 있다. 당시 어떤 경로로 주소를 얻었는지는 확인하지 못했지만, 주소를 얻는 데 성공했다고 그 주소의 웹 서버까지 TCP 연결이 된다는 뜻은 아니었다.

## 홈랩으로 가는 경로가 영향을 줬을까?

외부에서도 홈랩의 K3s API Server에 접근할 수 있도록 Windows에 Tailscale을 설치하고 Subnet Router를 구성해 뒀다. 집에서 사용하던 LAN 주소가 `172.30.1.x`였는데, 조금 전 Windows의 `SourceAddress`도 `172.30`으로 시작했다. 홈랩으로 보내려고 추가한 경로가 어디까지 적용되는지 확인했다.

```powershell
Get-NetIPConfiguration
route print -4
tailscale status
```

| Windows의 목적지 경로 | 다음 홉 | 인터페이스 |
|---|---|---|
| `0.0.0.0/0` | `172.30.1.254` | Wi-Fi |
| `172.16.0.0/12` | On-link | Wi-Fi |
| `172.30.1.80/32` (예시) | Tailscale 경유 | Tailscale |
| `172.30.48.0/20` | On-link | vEthernet (WSL) |

홈랩 경로는 특정 호스트 하나에만 적용되는 `/32`였다. `1.1.1.1`은 여기에 해당하지 않는다. `tailscale down`을 실행하고 `route print -4`에서 해당 경로가 사라진 것까지 확인했지만, WSL에서 `1.1.1.1:443`으로 다시 연결해도 결과는 같았다.

## 기본 경로는 있는데 왜 연결되지 않을까?

이번에는 WSL에서 `ip route`를 실행했다. `eth0`에 해당하는 두 줄을 발췌했다.

```text
default via 172.30.48.1 dev eth0 proto kernel onlink
172.30.48.0/20 dev eth0 proto kernel scope link src 172.30.54.109
```

WSL의 기본 게이트웨이 `172.30.48.1`은 Windows의 `vEthernet (WSL)` 주소와 일치했다. 그런데 바로 다음 줄에 있는 WSL의 주소 범위가 눈에 들어왔다.

`172.30.48.0/20`은 `172.30.48.0`부터 `172.30.63.255`까지다. Wi-Fi의 `172.16.0.0/12`가 이 범위 전체를 포함했다. 게다가 **Windows가 Wi-Fi에서 할당받은 `172.30.50.162`도 WSL 내부 대역에 들어갔다.**

아래 박스는 인터페이스가 연결된 위치가 아니라 IP가 속하는 주소 범위를 나타낸다.

```mermaid
flowchart TD
    accTitle: Wi-Fi의 /12 안에 WSL의 /20 전체가 있고 물리 Wi-Fi IP까지 그 /20 안에 포함된다
    subgraph wifi["Wi-Fi 주소 범위 · 172.16.0.0/12"]
        direction TB
        R["Wi-Fi 게이트웨이<br/>172.30.1.254"]
        subgraph nat["WSL NAT · 172.30.48.0/20"]
            direction TB
            G["WSL 게이트웨이<br/>172.30.48.1"]
            W["물리 Wi-Fi IP도 포함<br/>172.30.50.162"]
            L["WSL eth0<br/>172.30.54.109"]
            G ~~~ W ~~~ L
        end
        R ~~~ nat
    end
    style wifi fill:#edf4ff,stroke:#3467b2,color:#183e78
    style nat fill:#fff7df,stroke:#b98216,color:#704600
    style R fill:#fff,stroke:#3467b2,color:#183e78
    style G fill:#fff,stroke:#7961b5,color:#462a80
    style L fill:#f0edff,stroke:#7961b5,color:#462a80
    style W fill:#fce4e6,stroke:#ba4050,color:#822431,stroke-width:2px
```

처음에는 두 대역이 겹쳐서 Windows가 패킷을 엉뚱한 인터페이스로 보낸다고 생각했다. 목적지와 일치하는 경로가 여러 개면 가장 구체적인 경로를 우선하기 때문이다. 이를 [Longest Prefix Match](https://www.rfc-editor.org/rfc/rfc1812#section-5.2.4.3)라고 한다.

예를 들어 Wi-Fi에 `172.30.55.100`이라는 장비가 있다고 가정해보자. 이 주소는 Wi-Fi의 `/12`와 WSL의 `/20`에 모두 포함된다. 앞에서 확인한 Windows 경로 중 `/20`이 더 구체적이므로 실제 장비가 있는 Wi-Fi가 아니라 WSL 가상 인터페이스 쪽에서 그 주소를 찾게 된다.

그런데 내가 연결하려던 **`1.1.1.1`은 `/12`에도 `/20`에도 속하지 않았다.** WSL에서는 `172.30.48.1`로, Windows에서는 `172.30.1.254`로 보내는 기본 경로가 각각 있었다. 목적지를 잘못 찾아간다는 설명은 이번 요청에는 맞지 않았다.

Windows와 WSL에서 목적지가 같다면, 반대로 출발지는 어떻게 다를까?

## WSL에서 보낸 SYN의 출발지 주소는 어떻게 바뀔까?

Windows에서 직접 연결할 때는 처음부터 Wi-Fi IP인 `172.30.50.162`를 쓸 수 있다. 반면 WSL에서 보낸 패킷의 출발지는 `172.30.54.109`다. Wi-Fi 공유기에는 일반적으로 이 주소가 노트북 안의 가상 네트워크에 있다는 걸 알려주는 경로가 없다.

[WSL2의 NAT 모드](https://learn.microsoft.com/en-us/windows/wsl/networking)에서는 Windows가 외부로 패킷을 내보낼 때 출발지 IP를 Wi-Fi IP로 바꾼다. 이를 SNAT라고 한다. 이때 Windows NAT 기준으로 외부 주소는 Wi-Fi에 할당된 주소다. 공인 IP일 필요는 없다.

정상적인 연결에서 요청과 응답이 어떻게 달라지는지 보기 위해 **WSL 대역만 `10.250.0.0/20`으로 분리한 예시**를 그려봤다. 아래 WSL 주소와 포트, 변환 결과는 당시 패킷을 캡처한 값이 아니다.

```mermaid
sequenceDiagram
    accTitle: 정상 연결에서 SYN의 출발지와 SYN-ACK의 목적지가 같은 NAT 매핑을 통해 바뀌는 과정
    participant L as WSL
    participant N as Windows NAT
    participant R as Wi-Fi 측
    rect rgb(241, 238, 255)
        L->>N: SYN · 10.250.0.10:35462<br/>→ 1.1.1.1:443
        Note over N: 출발지 IP와 포트 변환<br/>매핑 기록
        N->>R: SYN · 172.30.50.162:52001<br/>→ 1.1.1.1:443
    end
    rect rgb(237, 244, 255)
        R-->>N: SYN-ACK · 1.1.1.1:443<br/>→ 172.30.50.162:52001
        Note over N: 매핑 조회<br/>목적지 IP와 포트 역변환
        N-->>L: SYN-ACK · 1.1.1.1:443<br/>→ 10.250.0.10:35462
    end
    L->>N: ACK
    N->>R: ACK
```

SYN을 보낼 때 목적지는 계속 `1.1.1.1:443`이다. 여기서는 출발지 IP뿐 아니라 포트도 `35462`에서 `52001`로 바꿨다. 여러 클라이언트가 같은 출발지 포트로 같은 서버에 연결해도 Wi-Fi 쪽 포트를 다르게 할당하면 응답을 구분할 수 있다. 이런 포트 변환을 PAT라고 하며, 매번 포트가 바뀌어야 하는 건 아니다.

그런데 SYN-ACK이 돌아왔을 때 패킷에는 원래 WSL 주소가 남아 있지 않다. Windows는 어떻게 `52001`로 온 응답을 `10.250.0.10:35462`로 보낼까?

SYN을 내보낼 때 기록한 변환 전후의 대응 관계를 찾는다. Microsoft가 **NAT flow state table**이라고 설명하는 연결 상태의 역할이다. 응답에서는 목적지 주소와 포트가 바뀌지만, 별도의 DNAT 규칙을 새로 만드는 게 아니라 기존 SNAT 매핑을 역방향으로 이용한다.

## WinNAT가 지원하지 않는 구성에 해당했다

정상 연결 예시에서 Windows가 출발지로 바꿔 쓴 `172.30.50.162`는 `10.250.0.0/20` 밖에 있다. 그런데 장애 당시에는 변환 전 WSL 주소인 `172.30.54.109`와 변환에 쓸 Wi-Fi 주소인 `172.30.50.162`가 **둘 다 `172.30.48.0/20` 안에** 있었다.

Windows NAT에서 이런 구성을 지원하는지 찾아보다가 Microsoft의 [Windows NAT (WinNAT) — Capabilities and limitations](https://techcommunity.microsoft.com/blog/virtualization/windows-nat-winnat----capabilities-and-limitations/382303)에서 다음 제약을 확인했다.

> External / Internal prefixes must not overlap

문서에는 노트북을 들고 이동하는 경우가 예시로 나온다. 다른 물리 네트워크에 접속하면서 호스트가 기존 NAT 내부 대역에 속하는 IP를 할당받았다면 NAT 내부 대역을 변경해야 한다고 설명한다. 내가 확인한 구성과 일치했다.

처음 라우팅 테이블을 볼 때와 WinNAT 제약을 확인할 때는 같은 연결을 두고도 서로 다른 IP를 비교하고 있었다.

```mermaid
flowchart TD
    accTitle: 목적지에는 기본 경로가 있지만 출발지로 쓸 Wi-Fi IP는 WinNAT 내부 대역에 포함된다
    A["WSL에서 시작한 연결<br/>목적지 1.1.1.1:443"]
    A -->|라우팅 테이블| D["어디로 보낼까?<br/>목적지 1.1.1.1"]
    A -->|WinNAT 구성 제약| S["어떤 주소로 나갈까?<br/>Wi-Fi IP 172.30.50.162"]
    D --> M["/12와 /20 모두 불일치<br/>기본 경로만 일치"]
    S --> P["WSL 내부 대역에 포함<br/>172.30.48.0/20"]
    M --> Y["경로 있음<br/>via 172.30.1.254"]
    P --> X["내부와 외부 주소 중첩<br/>지원하지 않는 구성"]
    style A fill:#f0edff,stroke:#7961b5,color:#462a80
    style D fill:#edf4ff,stroke:#3467b2,color:#183e78
    style S fill:#fff3cd,stroke:#b98216,color:#704600
    style Y fill:#def5e7,stroke:#278456,color:#145733
    style X fill:#fce4e6,stroke:#ba4050,color:#822431
```

왜 이런 제약을 뒀을까? 내 경우에는 WSL 내부 주소인지 확인하려고 `172.30.48.0/20`에 속하는지만 보면, 외부로 나갈 때 쓸 Wi-Fi IP까지 내부 주소로 분류된다. WinNAT가 내부와 외부를 명확히 구분할 수 있도록 이런 구성을 제한한 게 아닐까 생각했다. 문서에서 확인한 건 중첩을 지원하지 않는다는 점까지다.

## WSL은 그대로 두고 Wi-Fi를 바꿔봤다

물리 네트워크에서 받은 주소와 WSL 대역의 조합이 문제라면 WSL을 재시작하지 않아도 결과가 달라질 수 있었다. 스타벅스 Wi-Fi에서 휴대폰 핫스팟으로 바꾼 뒤 같은 요청을 보냈다.

```bash
ip route
curl -4 -Iv --connect-timeout 5 https://1.1.1.1
```

```text
* SSL connection using TLSv1.3
* SSL certificate verified via OpenSSL.
* Established connection to 1.1.1.1
  (1.1.1.1 port 443)
  from 172.30.54.109 port 35462
< HTTP/2 301
< location: https://one.one.one.one/
```

`ip route`의 게이트웨이와 경로는 그대로였다. `from 172.30.54.109`를 보니 실패할 때와 같은 WSL 주소로 이번에는 TLS 협상을 마치고 HTTP 리다이렉트 응답까지 받았다.

물론 핫스팟으로 바꾸면 Windows IP 외에 게이트웨이와 네트워크 정책도 바뀐다. 핫스팟에서 할당받은 Windows IP도 기록해 두지 않았다. 이번에는 반대로 **원래 Wi-Fi에서 WSL 대역을 바꾸면 어떻게 되는지** 확인하기로 했다.

## 기존 개발 환경을 유지하면서 WSL 대역을 변경했다

[Mirrored Networking](https://learn.microsoft.com/en-us/windows/wsl/networking#mirrored-mode-networking)을 사용하면 기존 WSL NAT 서브넷을 따로 관리하지 않아도 된다. 하지만 Windows 11 22H2 이상이 필요했고 내 노트북은 Windows **10** 22H2였다. NAT 모드를 유지하되 내부 대역만 옮기기로 했다.

### 새 대역을 정하기 전에 확인한 것

스타벅스의 `172.16.0.0/12`만 피했다가 Docker나 홈랩의 주소와 다시 겹칠 수 있었다. 그래서 Windows와 WSL의 경로, Docker 네트워크, Tailscale로 접근하는 홈랩 주소를 먼저 비교했다. Kubernetes는 원격 클러스터의 전체 설정을 확인하지 못해 기본값을 검사에 사용했다.

| 비교 대상 | 피하려고 한 IPv4 대역 |
|---|---|
| Wi-Fi와 홈랩 LAN | `172.16.0.0/12` 안에 홈랩의 `172.30.1.x` 주소도 포함 |
| 로컬 Docker 브리지 | `172.17.0.0/16`, `172.18.0.0/16` |
| Tailscale | `100.64.0.0/10` |
| [K3s](https://docs.k3s.io/cli/server) 기본값 | Pod `10.42.0.0/16`, Service `10.43.0.0/16` |
| [kind](https://kind.sigs.k8s.io/docs/user/configuration/) 기본값 | Pod `10.244.0.0/16`, Service `10.96.0.0/16` |
| [kubeadm](https://kubernetes.io/docs/reference/setup-tools/kubeadm/kubeadm-init/) 기본값 | Service `10.96.0.0/12` |

이 범위와 겹치지 않으면서 기존과 크기가 같은 `10.250.0.0/20`을 선택했다. 앞으로 다른 Wi-Fi나 VPN에서 이 대역을 사용한다면 다시 충돌할 수 있다.

또 `netsh interface portproxy show all`로 확인하니 홈 LAN과 Tailscale에서 개발 서버에 접근하는 여섯 규칙이 이전 WSL IP를 직접 참조하고 있었다. Docker 네트워크나 Tailscale ACL을 바꿀 필요는 없었지만, 이 규칙들은 재부팅 후 새 WSL IP를 확인하고 수신 주소와 포트는 그대로 둔 채 `connectaddress`만 갱신하도록 했다.

### 저장된 NAT 설정 변경

**레지스트리를 직접 수정한 건 내 환경에서 사용한 비공식 방법이다.** [공식 `.wslconfig` 설정](https://learn.microsoft.com/en-us/windows/wsl/wsl-config)이 아니므로 WSL 버전과 사용자별 설정에 따라 저장 위치나 적용 여부가 달라질 수 있다.

관리자 PowerShell에서 저장된 대역과 실제 사용 중인 대역이 일치하는지 확인했다.

```powershell
$path = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Lxss'
Get-ItemProperty -Path $path | Select-Object NatNetwork, NatGatewayIpAddress
```

참고한 `microsoft/WSL` 커밋 `0629695`의 [`src/windows/common/WslCoreConfig.cpp`에서 `Config::LoadSavedNatSettings`](https://github.com/microsoft/WSL/blob/0629695b0169b6148a5c7213688db8305aadbc83/src/windows/common/WslCoreConfig.cpp#L542-L608)는 사용자별 하위 키를 먼저 확인한다. [`src/windows/common/NatNetworking.cpp`의 `NatNetworking::CreateNetworkInternal`](https://github.com/microsoft/WSL/blob/0629695b0169b6148a5c7213688db8305aadbc83/src/windows/common/NatNetworking.cpp#L777-L876)은 저장된 대역을 사용할 수 없다고 판단하면 설정을 비울 수도 있다. 이 코드는 설치한 버전과 동일하다고 확인한 것이 아니라, 어떤 값을 점검할지 참고한 공개 구현이다.

내 환경에서는 사용자별 설정과 기존에 저장된 WSL IP도 확인했다. 개인용 PowerShell 스크립트로 NAT 설정과 Portproxy 규칙을 백업한 뒤 `wsl --shutdown`으로 WSL을 종료하고 다음 두 값을 변경했다.

```diff
-NatNetwork          172.30.48.0/20
-NatGatewayIpAddress 172.30.48.1
+NatNetwork          10.250.0.0/20
+NatGatewayIpAddress 10.250.0.1
```

## 다시 스타벅스 Wi-Fi에서 요청을 보냈다

Windows를 재부팅하고 스타벅스 Wi-Fi에 연결한 뒤, 처음 타임아웃됐던 OpenAI 인증 서버에 WSL에서 다시 요청했다.

```bash
ip route
curl -4 -I --connect-timeout 5 https://auth.openai.com
```

이번에는 HTTPS 응답을 받았다. 변경 후의 전체 출력은 남아 있지 않아 새로 할당받은 IP나 HTTP 상태 코드는 기록하지 않았다. 여기서 확인한 건 인증 서버까지의 HTTPS 통신이다. Pi의 OAuth 로그인이나 외부에서 들어오는 Portproxy 여섯 규칙까지 검증한 것은 아니다.

WSL을 그대로 두고 핫스팟으로 옮겼을 때도 연결됐고, WSL 대역을 바꾸고 원래 Wi-Fi로 돌아왔을 때도 연결됐다. 재부팅과 재접속의 영향까지 분리한 실험은 아니지만, 장애 당시 주소 구성이 Microsoft가 설명한 제약과 일치했다는 점까지 종합해 **WSL NAT 내부 대역과 Windows Wi-Fi IP의 중첩을 가장 유력한 원인으로 판단했다.**

처음에는 `1.1.1.1`로 가는 경로만 찾았다. 정작 문제를 이해하는 데 도움이 된 값은 Windows에서 **연결에 성공했을 때** 출력된 `SourceAddress`였다.

**목적지에 대한 라우팅 경로가 정상적으로 존재한다는 사실이 해당 패킷의 종단 간 통신을 보장하지는 않는다.**
