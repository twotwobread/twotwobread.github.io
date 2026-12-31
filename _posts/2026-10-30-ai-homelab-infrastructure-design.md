---
layout: post
category: projects
series: AI Homelab
series_order: 2
tags: [homelab, kubernetes, k3s, tailscale, oidc, dex, vault]
comments: false
title: "집 밖에서 K3s에 접속하고 GitHub 계정으로 로그인하기"
subtitle: "Tailscale로 접속 경로를 만들고 Dex로 Kubernetes와 Vault에 로그인했다"
share-description: "기존 LAN 주소를 유지한 채 WSL에서 K3s에 접속하고, 관리자 kubeconfig를 공유하지 않고도 사용자별 권한을 줄 수 있게 구성했다."
---

- [집에 있던 장비]({% post_url 2026-10-29-ai-homelab-introduction %}) 두 대에 K3s를 설치했다.
- 집 밖에서도 평소 쓰던 `ssh`와 `kubectl` 명령을 그대로 쓰고 싶었다.
- 다른 사람도 쓴다면 어떻게 할까? 내가 쓰던 `kubeconfig`를 그대로 주면 그 사람도 내 관리자 권한으로 접속하게 된다.

## 노드 구성

| 장비 | CPU | 역할 |
| --- | --- | --- |
| 미니 PC | amd64 | K3s 서버, Dex, Vault |
| Raspberry Pi | arm64 | K3s 워커 |

- 두 장비의 사양을 고려해 K3s를 선택했다. 다른 배포판과 자원 사용량을 비교해 본 건 아니다.
- 양쪽 노드에 모두 배포할 이미지라면 `amd64`와 `arm64`를 지원하는지 확인해야 한다.

## 집 밖에서 기존 LAN 주소를 그대로 쓰려면?

- 미니 PC와 Pi는 집에 있는 동안 LAN으로 통신한다. 외부 접속 때문에 노드 주소까지 바꾸고 싶지는 않았다.
- 미니 PC에서 자신의 LAN IP 하나만 `/32`로 광고했다. 노트북은 Tailscale을 통해 이 주소에 접근한다.

```mermaid
flowchart TB
    accTitle: 노트북은 Tailscale을 거쳐 미니 PC의 기존 LAN 주소에 접속하고 두 노드는 LAN으로 통신한다
    subgraph laptop["관리 노트북"]
        W["WSL · ssh / kubectl"] -->|Windows 네트워크| T["Tailscale"]
    end
    subgraph lan["집 LAN"]
        M["미니 PC · K3s 서버"] <-->|LAN| P["Pi · K3s 워커"]
    end
    T -->|"미니 PC LAN IP /32"| M
```

- Windows에만 Tailscale을 설치했다. WSL에서는 기존 SSH 키와 OpenSSH를 쓴다.
- Tailscale은 접속 경로를 제공한다. SSH 로그인에는 기존 키를, Kubernetes API 요청에는 별도 인증 정보를 쓴다.

## 관리자 kubeconfig를 공유하지 않고 로그인하기

- `kubeconfig`에는 API 서버 주소 외에 사용자 인증 정보도 들어갈 수 있다.
- 클러스터 주소와 로그인 방법은 공유하되 각자 GitHub 계정으로 로그인할 수 있게 했다.
- GitHub 계정과 Kubernetes를 연결하는 OIDC 공급자로 Dex를 사용했다.

```mermaid
sequenceDiagram
    accTitle: 로그인 도구가 Dex에서 받은 ID 토큰을 kubectl이 K3s에 직접 보낸다
    participant C as kubectl과 로그인 도구
    participant D as Dex
    participant K as K3s API
    C->>D: OIDC 로그인 시작
    Note over C,D: 브라우저에서 GitHub 로그인
    D-->>C: ID 토큰 발급
    C->>K: ID 토큰을 담아 API 요청
    K->>K: 토큰 검증 후 RBAC 확인
    K-->>C: API 응답
```

1. 미니 PC에서 Docker Compose로 Dex를 실행하고 Tailscale Serve로 HTTPS 포트 `8443`을 열었다.
2. GitHub OAuth App의 callback을 Dex의 `/callback`으로 지정했다.
3. K3s에는 Dex의 issuer, client ID와 사용자 식별에 쓸 claim을 설정했다. WSL의 로그인 도구에도 같은 issuer를 지정했다.

- 로그인 후 `kubectl`이 요청을 보내는 곳은 K3s API 서버다. Dex가 매번 요청을 전달하지 않는다.
- 일단 내 OIDC 신원에만 `cluster-admin`을 연결했다. 사용자나 그룹별로 역할을 나누는 작업은 남아 있다.
- 기존 관리자 인증 정보는 비상 접근용으로 보관한다. 로컬에 캐시된 로그인 토큰도 보호해야 한다.

## Vault에도 같은 계정으로 로그인하기

- 이전 프로젝트에서 `.env` 파일을 따로 관리했다. 값 하나를 찾으려면 그 파일을 누가 갖고 있는지부터 알아야 했다.
- 이번에는 Vault에 값을 두고 읽을 수 있는 경로를 정책으로 정하기로 했다.

| 항목 | 설정 |
| --- | --- |
| 실행 환경 | 미니 PC의 Docker Compose, host network |
| 저장소 | 단일 노드 Raft |
| API | 미니 PC의 Tailscale IP에 바인딩, TLS 사용 |
| 사용자 로그인 | Dex OIDC |
| 접근 권한 | Vault policy |

- Vault를 초기화하고 unseal한 뒤 내 계정으로 로그인했다. 같은 계정이라도 Kubernetes의 RBAC와 Vault의 policy는 따로 적용한다.
- 워크로드가 직접 시크릿을 읽는 과정은 여기까지의 테스트에 포함하지 않았다.
- Dex와 Vault는 K3s 밖에서 실행한다. 다만 미니 PC가 꺼지면 K3s 서버와 두 서비스가 같이 내려간다.
