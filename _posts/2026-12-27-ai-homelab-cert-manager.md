---
layout: post
category: projects
series: AI Homelab
series_order: 5
tags: [homelab, kubernetes, k3s, karpenter, cert-manager, vault, aws, iam-roles-anywhere]
comments: false
title: "EC2가 한 대도 없을 때 Karpenter는 어떻게 AWS에 인증할까?"
subtitle: "cert-manager와 Vault로 인증서를 갱신하고 IAM Roles Anywhere로 AWS 세션 받기"
share-description: "집에 있는 미니 PC에서 Karpenter를 실행하면서 만난 인증서 갱신 문제와 컨테이너 이미지에 서명 도구를 넣고도 실행하지 못한 이유를 정리했다."
---

- [지난번]({% post_url 2026-11-23-ai-homelab-k3s-ec2-vxlan %})에는 직접 EC2를 한 대 띄워서 집에 있는 K3s에 붙였다. 이번엔 EC2를 띄우는 일을 Karpenter에 맡겨 보려고 했다.
- 그런데 평소에는 EC2를 한 대도 켜 두지 않을 생각이었다. 첫 번째 EC2를 만들 Karpenter는 집에 있는 미니 PC에서 돌아간다.
- 미니 PC에는 EC2처럼 인스턴스 프로필을 붙일 수 없다. 그럼 Karpenter는 무슨 자격으로 AWS API를 호출할까?

## 일주일 뒤에 파드를 하나 더 배포하면?

- 처음에는 AWS STS에서 받은 임시 자격 증명을 Secret에 넣고 Karpenter 파드에 환경 변수로 넘기려고 했다.
- 오늘 테스트는 할 수 있다. 그런데 일주일 뒤에 다시 파드를 배포할 때쯤이면 이미 만료된 값이다. Secret을 바꿔도 실행 중인 프로세스가 읽은 환경 변수는 그대로다.
- EC2가 필요할 때마다 내가 먼저 로그인해서 값을 바꿔 줘야 한다면 처음에 기대한 자동 확장과 거리가 멀었다.

| 방법 | 이 환경에서 고려한 점 |
| --- | --- |
| IAM 사용자 액세스 키 | 장기 키를 클러스터에 보관하고 직접 교체해야 한다. |
| Kubernetes 서비스 계정 토큰으로 AWS 역할 사용 | AWS에서 OIDC 발급자 정보와 공개키를 조회할 수 있어야 한다. 집에 있는 K3s의 발급자 주소는 사설 주소였다. |
| IAM Roles Anywhere | 집에 있는 [Vault]({% post_url 2026-10-30-ai-homelab-infrastructure-design %})를 인증 기관으로 쓸 수 있다. 대신 인증서의 발급과 갱신을 관리해야 한다. |

- 세 번째 방법을 선택했다. Vault에 전용 인증 기관(CA)을 만들고 공개 CA 인증서를 AWS에 신뢰 기준으로 등록했다. CA 개인키는 Vault에 둔다.
- 이제 Karpenter는 인증서와 개인키로 서명한 요청을 보내 AWS 임시 자격 증명을 받을 수 있다. 그런데 **서명에 쓰는 인증서도 만료된다.** 이걸 매번 교체하지 않으려고 cert-manager를 도입했다.

## cert-manager는 어디까지 담당할까?

```mermaid
flowchart TB
    accTitle: cert-manager가 Vault에서 서명받은 인증서를 Secret에 저장하면 Karpenter 파드에서 읽어 AWS 세션을 요청한다
    V["Vault PKI"] -->|서명한 인증서| M["cert-manager"]
    M -->|발급·갱신| S["Kubernetes Secret<br/>인증서와 개인키"]
    S -->|읽기 전용 마운트| K["Karpenter 파드<br/>AWS SDK와 서명 도구"]
    K -->|인증서와 서명한 요청| R["IAM Roles Anywhere"]
    R -.->|임시 자격 증명| K
    K -->|임시 자격 증명으로 호출| E["EC2 API"]
    style S fill:#eff6ff,stroke:#3475ae
    style R fill:#fff7ed,stroke:#be6c21
    style E fill:#fff7ed,stroke:#be6c21
```

- **인증서가 필요할 때** — cert-manager가 키 쌍을 만들고 Vault에 인증서 서명을 요청한다. 서명받은 인증서와 개인키를 각각 Secret의 `tls.crt`, `tls.key`에 저장한다.
- **AWS 세션이 필요할 때** — Karpenter의 AWS SDK가 `credential_process`에 지정한 [서명 도구](https://docs.aws.amazon.com/rolesanywhere/latest/userguide/credential-helper.html)를 실행한다. 도구가 마운트된 개인키로 요청에 서명하고 IAM Roles Anywhere에서 받은 임시 자격 증명을 SDK에 돌려준다.
- 서명할 때 개인키를 AWS로 보내지 않는다. AWS에 등록한 CA가 신뢰할 인증서의 범위를 정하고, 실제 EC2 작업 권한은 IAM 역할의 정책으로 제한했다.

### Vault에는 누가 로그인할까?

- 미니 PC에서 Vault에 접속할 때는 내 GitHub 계정으로 로그인했다. 사람이 없는 시간에도 인증서를 갱신하려면 cert-manager가 쓸 신원이 필요했다.
- [Vault Issuer](https://cert-manager.io/docs/configuration/vault/)의 `serviceAccountRef`에 인증서 발급 전용 서비스 계정을 지정했다.

```mermaid
sequenceDiagram
    accTitle: Vault가 K3s에 서비스 계정 토큰을 검증한 뒤 cert-manager의 인증서 서명 요청을 처리한다
    participant M as cert-manager
    participant K as K3s API
    participant V as Vault
    M->>K: 전용 서비스 계정 토큰 요청
    K-->>M: 단기 토큰
    M->>V: 토큰으로 로그인
    V->>K: TokenReview
    K-->>V: 서비스 계정 확인
    V-->>M: Vault 토큰
    M->>V: 인증서 서명 요청
    V-->>M: 서명한 인증서
```

- 여기서 토큰이 하나 더 필요했다. Vault도 `TokenReview`를 호출하려면 K3s API에 인증해야 한다.
- 발급 요청용 계정과 토큰 검증용 계정을 분리했다. 검증용 토큰의 수명은 72시간이고, 12시간마다 새로 받아 Vault 설정을 갱신하도록 했다.
- 발급용 계정의 Vault 권한은 전용 서명 경로로 제한했다. 테스트할 때 다른 서비스 계정으로 같은 역할에 로그인하면 `403`이 돌아왔다.

### 인증서가 바뀌면 파드를 다시 띄워야 할까?

- `Issuer`에는 어디에 서명을 요청할지, [Certificate](https://cert-manager.io/docs/usage/certificate/)에는 어떤 인증서를 언제 갱신할지 지정했다. 아래는 운영 설정에서 갱신과 관련된 부분만 남긴 예시다.

```yaml
spec:
  secretName: controller-identity
  duration: 24h
  renewBefore: 8h
  privateKey:
    rotationPolicy: Always
  issuerRef:
    name: controller-issuer
    kind: Issuer
```

- 인증서의 수명은 24시간이다. 만료 8시간 전부터 갱신하고 키 쌍도 새로 만든다.
- Secret을 디렉터리째 읽기 전용으로 마운트했다. 서명 도구가 다음에 실행될 때 같은 경로에서 새 인증서와 개인키를 읽게 했다.
- Secret에 개인키가 들어가므로 K3s 저장소 암호화 상태도 확인했다. 컨트롤러의 서비스 계정으로 Kubernetes API를 통해 Secret을 직접 조회하는 요청은 거부됐다.

## 파일이 있는데 왜 실행이 안 될까?

- 처음에는 Karpenter 이미지에 서명 도구 하나만 추가하면 될 줄 알았다. 호스트에서 실행한 `aws_signing_helper version`도 정상적으로 버전을 출력했다.
- 같은 파일을 기존 컨트롤러 이미지에 마운트하고 실행했더니 `no such file or directory`가 나왔다.

### 첫 번째로 없었던 건 동적 로더였다

- 파일은 마운트한 위치에 있었다. 바이너리가 실행될 때 찾는 `/lib64/ld-linux-x86-64.so.2`가 이미지에 없었다.
- 그럼 정적으로 빌드한 실행 파일을 넣으면 될까? 이번엔 실제 AWS를 호출하지 않고 임시 자격 증명 형식의 테스트 값을 출력하는 정적 바이너리로 바꿨다.
- AWS SDK를 통해 실행하니 오류가 바뀌었다.

```text
exec: "sh": executable file not found in $PATH
```

### 두 번째로 없었던 건 셸이었다

- 서명 도구를 직접 실행하는 경우와 SDK가 `credential_process`를 실행하는 경우의 차이였다.
- 테스트한 Go SDK의 [DefaultNewCommandBuilder.NewCommand](https://github.com/aws/aws-sdk-go-v2/blob/credentials/v1.20.6/credentials/processcreds/provider.go#L91-L104)는 Linux에서 `sh -c`로 명령을 실행했다. 서명 도구를 정적으로 빌드해도 셸은 필요했다.

### 서명 도구가 실행되도록 이미지를 다시 만들었다

- 처음에는 Debian `bookworm-slim` 위에 Karpenter 공식 이미지의 컨트롤러 바이너리와 CA 인증서 묶음을 복사하고 `aws_signing_helper`를 추가했다. 컨트롤러는 다시 컴파일하지 않고 원본과 SHA-256이 같은지 확인했다.
- 이번엔 이미지 안에서도 서명 도구가 실행됐다. SDK에 유효기간이 4초인 테스트용 자격 증명을 넘겨 봤다. 만료 전에는 캐시된 값을 쓰고, 만료 후에는 명령을 다시 실행해 새 값을 받았다.
- 셸과 동적 로더를 쓰려고 Debian을 추가했다. 그 과정에서 어떤 취약점이 같이 들어왔는지 배포 전에 Trivy로 이미지를 스캔해 봤다.

```bash
trivy image --scanners vuln --severity HIGH,CRITICAL "$IMAGE"
```

### Debian에서 실제로 필요한 파일만 가져오면 어떨까?

- Trivy가 인식한 OS 패키지는 88개였다. 이 중 실제로 실행에 필요한 파일만 골라 빈 이미지(`FROM scratch`)에 복사했다.
- `/bin/sh`로 쓸 `dash`, 동적 로더, `libc`, `libresolv`는 남기고 패키지 관리자와 일반 유틸리티는 뺐다.
- 파일만 복사하면 Trivy가 패키지 버전을 식별하지 못할 수 있다. 그래서 배포판 정보와 `libc6`, `dash`의 패키지 메타데이터도 남겼다.

컨트롤러는 두 이미지 모두 `1.15.1`로 고정했다. 12월 24일에 Trivy `0.77.0`과 같은 취약점 DB로 비교한 결과다.

| 비교 항목 | Debian slim | scratch 기반 이미지 |
| --- | ---: | ---: |
| 이미지 크기 | 240.9 MB | 130.9 MB |
| Trivy가 인식한 OS 패키지 | 88개 | 2개 |
| OS 패키지 High / Critical | 11 / 1 | 1 / 0 |
| 컨트롤러 High | 6 | 6 |
| 서명 도구 High | 1 | 1 |

- 두 이미지에서 서명 도구 실행과 SDK 갱신 테스트가 모두 통과했다. 표의 숫자는 패키지별 탐지 건수다. 같은 취약점이 여러 패키지에서 잡힐 수 있고, 실제로 악용 가능한지까지 테스트한 건 아니다.
- **컨트롤러에서 잡힌 6건은 그대로였다.** 베이스 이미지를 바꿔도 복사한 Go 바이너리 안의 의존성은 그대로였기 때문이다.

### 컨트롤러 버전은 어디까지 올릴까?

- 12월 27일에는 최소 이미지의 Debian 라이브러리와 서명 도구를 그대로 두고 공식 컨트롤러 바이너리만 바꿔 봤다. 두 후보는 같은 날 같은 DB로 다시 스캔했다.
- `1.15.5`와 `1.16.0` 모두 컨트롤러의 High·Critical 탐지가 0건이었고, SDK 갱신 테스트도 통과했다. 마이너 버전까지 올려도 추가로 줄어드는 탐지가 없어서 `1.15.5`를 선택했다.
- 최종 이미지 전체에서는 Critical 0건, High 2건이 남았다. 하나는 `libc6`, 다른 하나는 서명 도구에 포함된 Go 모듈 `golang.org/x/net`에서 잡혔다. 두 건은 스캔에서 제외하지 않고 후속 패치 확인 대상으로 남겼다.
- Helm 차트는 `1.15.1`을 유지하고 직접 만든 컨트롤러 이미지 `1.15.5-ra1`을 배포했다.

| 항목 | 버전 |
| --- | --- |
| K3s | v1.36.5+k3s1 |
| cert-manager | v1.22.0 |
| 최초 재현에 사용한 Karpenter 이미지 | v1.15.1 |
| 재현 이미지의 AWS SDK for Go v2 credentials | v1.20.6 |
| 배포한 컨트롤러 이미지 | 1.15.5-ra1 |
| aws_signing_helper | 1.8.7 |

## 첫 세션이 만료된 뒤에도 AWS를 조회할 수 있을까?

- EC2를 만들기 전에 조회 권한만으로 확인했다. 파드가 재시작하면 처음부터 다시 인증할 수 있으니 파드 UID와 재시작 횟수도 같이 봤다.
- AWS 세션은 15분, 운영 인증서는 24시간이다. **15분 뒤에 AWS를 조회했다고 인증서 교체까지 확인한 건 아니다.** 그래서 테스트를 둘로 나눴다.

### 진단 파드에서 인증서 교체 확인

1. 테스트 인증서의 수명을 1시간, 갱신 시점을 만료 54분 전으로 설정했다. 발급 후 약 6분이면 갱신을 시도한다.
2. Secret의 인증서 일련번호와 공개키 지문이 바뀌었다. 약 56초 뒤 같은 파드에서도 새 인증서와 개인키가 서로 맞는 걸 확인했다.
3. 첫 AWS 세션이 만료된 뒤 같은 프로세스가 새 인증서로 세션을 받았다. 서울 리전 가용 영역 4개를 다시 조회했다.

### 실제 Karpenter 파드에서 세션 갱신 확인

| 한국 시각 | CloudTrail에서 확인한 내용 |
| --- | --- |
| 16:34:06 | 첫 `CreateSession` 성공 |
| 16:34:25 | `DescribeInstanceTypes` 성공 |
| 16:49:06 | 첫 세션의 만료 시각 |
| 16:49:25 | 같은 인증서로 새 세션 발급 |
| 16:50:27 | `DescribeInstances` 성공 |

- 컨트롤러 파드의 UID는 그대로였고 재시작은 0회였다. 이때 서울 리전에 실행 중인 EC2도 0대였다.
- 여기까지 확인한 건 집에 있는 Karpenter가 혼자서 AWS 세션을 다시 받아 조회할 수 있다는 점이다. 운영 인증서가 만료된 뒤의 동작은 이 테스트만으로는 알 수 없다.
- 다음에는 실제로 배치할 수 없는 파드를 하나 만들고 EC2가 뜨는지, 그 노드에 파드까지 배치되는지 확인해 보려고 한다.
