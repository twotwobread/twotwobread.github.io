---
layout: post
category: projects
series: AI Homelab
series_order: 3
tags: [homelab, kubernetes, k3s, tailscale, oidc, dex, vault, networking]
comments: false
title: "같은 Dex 주소인데 왜 요청하는 곳에 따라 결과가 달라질까?"
subtitle: "K3s에서 받은 Traefik 인증서와 Vault에서 받은 TCP RST"
share-description: "호스트의 443 DNAT 규칙과 Docker bridge의 패킷 경로를 따라가며 OIDC 로그인이 실패한 두 원인을 좁혔다."
---

- [Dex를 연동하고]({% post_url 2026-10-30-ai-homelab-infrastructure-design %}) GitHub 로그인까지 마쳤다. 그런데 `kubectl auth whoami`를 실행하니 `Unauthorized`가 나왔다.
- 포트를 바꿔서 해결하고 나니 이번엔 같은 미니 PC에 띄운 Vault가 Dex에 접속하지 못했다.

| 요청한 곳 | 목적지 | 결과 |
| --- | --- | --- |
| K3s API 서버 | Dex 도메인 443 | Traefik 기본 인증서 |
| 미니 PC 호스트 | 같은 도메인 8443 | HTTPS 성공 |
| Docker bridge 컨테이너 | 같은 도메인 8443 | Connection refused |

## Dex에 요청했는데 왜 Traefik 인증서가 올까?

- 브라우저에서 로그인이 끝나도 API 서버는 Dex의 정보를 따로 조회해야 한다. OIDC discovery 문서에 issuer와 서명 검증용 공개키를 조회할 주소가 들어 있다.
- 미니 PC에서 아래 명령으로 K3s 로그와 DNS 조회 결과를 확인했다. 명령의 도메인과 IP는 예시로 치환했다.

```bash
sudo journalctl -u k3s --since "10 minutes ago" --no-pager
getent ahostsv4 "$DEX_HOST"
tailscale ip -4
```

1. API 서버가 OIDC 인증기를 초기화하다 TLS 인증서 이름이 맞지 않아 실패했다. 응답은 Traefik 기본 인증서였다.
2. DNS가 반환한 주소는 미니 PC의 Tailscale IP와 같았다.
3. `--resolve`로 연결할 IP를 고정하고 `--noproxy`로 프록시를 제외해도 인증서 검증이 실패했다.

```bash
curl --noproxy '*' --resolve "$DEX_HOST:443:$HOST_IP" \
  --connect-timeout 5 --max-time 10 -v \
  "https://$DEX_HOST/.well-known/openid-configuration"
```

### 호스트의 443 포트를 누가 쓰고 있나?

- `sudo iptables-save -t nat`로 호스트에서 만든 패킷이 거치는 `OUTPUT` 체인을 확인했다.
- 목적지가 로컬 주소면 `CNI-HOSTPORT-DNAT`을 거쳤다. 이 중 TCP 443의 목적지를 ServiceLB 파드의 443으로 바꾸는 규칙이 있었다.
- K3s의 ServiceLB가 Traefik을 노출하기 위해 사용하던 `hostPort`였다.

```mermaid
flowchart TB
    accTitle: 미니 PC의 443 요청은 ServiceLB로 바뀌고 8443 요청은 Tailscale Serve에 도착한다
    K["K3s API 서버"] -->|Dex 도메인| H["미니 PC의 Tailscale IP"]
    H -->|443 · DNAT| S["ServiceLB 파드"]
    S -->|전달| T["Traefik 기본 인증서"]
    H -->|8443 · 규칙 제외| F["Tailscale Serve"]
    F -->|"127.0.0.1:5556"| D["Dex discovery 문서"]
    style T fill:#fff1ef,stroke:#b74d34
    style D fill:#ecf8ee,stroke:#24845c
```

- Traefik 설정을 바꾸면 기존 ingress에도 영향이 간다. Dex 쪽 포트를 옮겼다.
- issuer에 포트가 포함돼서 Serve만 바꿔서는 안 됐다.

| 변경 대상 | 변경 내용 |
| --- | --- |
| Tailscale Serve | HTTPS 8443으로 Dex 노출 |
| Tailscale 접근 정책 | 관리 노트북에서 TCP 8443 접근 허용 |
| Dex issuer | `https://<DEX_DNS_NAME>:8443` |
| Dex의 GitHub connector redirect URI | 새 Dex 주소의 `/callback` |
| GitHub OAuth App callback | Dex의 새 callback과 일치 |
| K3s OIDC 설정 | 새 Dex issuer 사용 |
| kubeconfig의 OIDC 로그인 도구 | 같은 issuer 사용 |

- 다시 로그인한 뒤 `kubectl auth whoami`로 내 신원을 확인했다. RBAC 적용 후 `kubectl auth can-i`와 실제 노드·파드 조회까지 성공했다.

## 호스트에서 잘 되는데 Vault에서는 왜 안 될까?

- Vault도 OIDC 로그인을 처리하려면 서버에서 Dex로 요청을 보내야 한다.
- 미니 PC에서 성공한 URL을 Vault와 같은 Docker bridge에서 호출하니 `Connection refused`가 났다. 이번엔 TLS 인증서를 받기도 전에 실패했다.

### 네트워크 모드만 바꿔 보기

- 같은 curl 이미지에 같은 도메인과 IP를 넘겼다. 아래는 두 번의 비교를 한 번에 실행하도록 정리한 예시다. `BRIDGE_NETWORK`는 Vault가 사용한 Docker 네트워크 이름이다.

```bash
for network in "$BRIDGE_NETWORK" host; do
  docker run --rm --network "$network" curlimages/curl:8.12.1 \
    --noproxy '*' --resolve "$DEX_HOST:8443:$HOST_IP" \
    --connect-timeout 5 --max-time 10 -sS -o /dev/null \
    -w 'HTTP=%{http_code}\n' \
    "https://$DEX_HOST:8443/.well-known/openid-configuration"
done
```

```mermaid
sequenceDiagram
    accTitle: bridge에서 보낸 SYN에는 호스트가 RST를 반환했고 host 모드에서는 HTTP 200을 받았다
    participant C as curl 컨테이너
    participant H as 미니 PC
    participant D as Dex
    Note over C,H: Docker bridge
    C->>H: veth와 bridge를 거친 SYN
    H-->>C: RST, ACK
    Note over C,H: host network
    C->>H: 같은 주소의 8443에 연결
    H->>D: Serve가 요청 전달
    D-->>H: discovery 문서
    H-->>C: HTTP 200
```

- `tcpdump`에서 컨테이너의 SYN이 `veth`와 Docker bridge를 거쳐 호스트로 들어오는 걸 확인했다. 바로 반대 방향으로 RST가 나갔다.
- 이번 요청에 해당하는 DNAT나 INPUT의 REJECT 규칙은 찾지 못했다. INPUT 기본 정책은 ACCEPT였다.
- 리스너를 다시 보니 IP 뒤에 **`%tailscale0`**가 붙어 있었다.

```text
LISTEN ... <호스트 IP>%tailscale0:8443 ... tailscaled
```

### 호스트에서 보낸 패킷은 lo를 타는데 왜 성공할까?

- `ip route get "$HOST_IP"`로 보면 호스트가 자기 주소로 보내는 패킷은 `lo`를 탄다. 그런데 로컬 라우팅 테이블에서 해당 주소의 기기는 `tailscale0`였다.
- 테스트 환경은 Linux `6.8.0-147-generic`, Tailscale `1.104.2`였다. upstream Linux v6.8과 비교해 봤다.

1. [로컬 목적지 처리](https://github.com/torvalds/linux/blob/v6.8/net/ipv4/route.c#L2788-L2807)에서 원래 출력 기기를 보존하고 [라우트 생성 시](https://github.com/torvalds/linux/blob/v6.8/net/ipv4/route.c#L2593-L2598) `rt_iif`에 저장한다.
2. [inet_iif()](https://github.com/torvalds/linux/blob/v6.8/include/net/route.h#L341-L349)는 이 값이 있으면 먼저 사용한다.
3. [기기 바인딩 비교](https://github.com/torvalds/linux/blob/v6.8/include/net/inet_sock.h#L145-L151)에서는 소켓에 지정한 기기와 조회할 때 전달받은 기기 정보를 비교한다.

- 호스트 요청은 `lo`를 거쳐도 소켓을 찾을 때 `tailscale0` 정보가 남을 수 있다. Docker bridge로 유입된 요청은 이 조건에 맞지 않았을 것으로 봤다.
- 패킷과 소스 코드를 대조한 추론이다. 실행 중인 커널에서 해당 비교가 실패하는 순간까지 추적하지는 않았다.

### Vault 설정 변경

- 내부 HTTPS 프록시를 추가하는 방법도 있었지만, 같은 이미지에서 이미 성공한 host network를 사용했다.
- Docker 포트 매핑을 제거하고 Vault API는 미니 PC의 Tailscale IP에, 단일 노드용 클러스터 리스너는 loopback에 바인딩했다.
- 기존 데이터로 unseal한 뒤 OIDC 로그인에 성공했다.
- 이 구성에서는 Vault 컨테이너가 호스트의 localhost 서비스에도 접근할 수 있다. TLS와 인증은 유지했고 인증서 갱신도 별도로 관리해야 한다.
