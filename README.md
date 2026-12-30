# Depth-First Search

이수영의 [기술 블로그](https://twotwobread.github.io/)입니다. Kubernetes와 Linux가 내부에서 어떻게 동작하는지 살펴보고, AI Homelab에서 모델 서빙 인프라를 직접 설계하고 구현한 과정을 기록합니다.

[학습 기록](https://twotwobread.github.io/learning/) · [프로젝트](https://twotwobread.github.io/projects/) · [시리즈별로 읽기](https://twotwobread.github.io/series/)

## 로컬에서 읽기

Jekyll로 만들고 GitHub Pages에 발행합니다. [mise](https://mise.jdx.dev/)가 설치된 환경에서 저장소 루트로 이동한 뒤 다음 명령을 실행하세요.

```bash
mise install
mise exec -- bundle install
mise exec -- bundle exec jekyll serve --drafts --host 127.0.0.1 --port 4000
```

[로컬 미리보기](http://127.0.0.1:4000/)에는 발행 전 초안도 표시됩니다. 설치와 빌드에 관한 자세한 내용은 [사이트 운영](docs/site.md#로컬-실행)에 정리했습니다.

## 글을 쓰고 관리하는 방법

게시글 한 편의 학습을 시작할 때 새 Git worktree와 브랜치를 만들고, 발행까지 하나의 Pull Request로 진행합니다. 초안 병합을 요청하면 같은 PR에서 글을 `_posts/`로 옮겨 발행합니다. 운영 문서 변경은 별도 작업으로 분리합니다.

병합을 맡은 에이전트는 병합과 필요한 배포를 확인한 뒤 해당 PR의 전용 작업 공간과 브랜치를 정리합니다. 미반영 변경이나 사용 중인 세션이 있으면 보존합니다. [병합 후 자동 정리 기준](docs/workflow.md#병합-후-자동-정리)을 참고하세요.

[Paseo로 작업 공간 만들기와 PR 절차](docs/workflow.md)를 참고하세요. 여러 작업을 동시에 미리 볼 때는 서버마다 다른 포트를 사용합니다.

- [집필 기준](docs/writing/guidelines.md) · [시각화](docs/writing/visuals.md) · [글을 다듬은 사례](docs/writing/examples.md)
- [시리즈별 집필 계획](docs/series/) · [파일 위치와 게시글 설정](docs/site.md#파일-위치) · [발행 절차](docs/publishing.md)

## 테마

Dean Attali의 [Beautiful Jekyll](https://github.com/daattali/beautiful-jekyll)을 기반으로 구성했습니다. [원본 테마의 MIT 라이선스](LICENSE)를 따릅니다.
