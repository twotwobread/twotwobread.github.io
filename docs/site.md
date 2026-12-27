# 사이트 운영

Depth-First Search는 이수영의 Jekyll 블로그다. GitHub Pages에서 `https://twotwobread.github.io`로 제공한다. 기반 테마는 [Beautiful Jekyll](https://github.com/daattali/beautiful-jekyll)이며 원본 테마의 MIT 저작권 고지는 [LICENSE](../LICENSE)에 유지한다.

## 파일 위치

| 위치 | 용도 |
|---|---|
| `_drafts/<slug>.md` | 아직 발행하지 않은 실제 게시글 |
| `_posts/YYYY-MM-DD-<slug>.md` | 발행 날짜가 정해진 게시글. 시간대와 URL 형식은 `_config.yml` 기준 |
| `docs/writing/` | 집필·시각화 기준과 판단 사례 |
| `docs/series/<slug>.md` | 시리즈별 질문, 편별 범위, 진행 상황과 발행 이력. 새 시리즈도 동일한 형식을 사용한다. |
| `_layouts/`, `_includes/`, `assets/` | 페이지 레이아웃, 재사용 컴포넌트, CSS·JS·이미지 |

`docs/` 문서는 일반 Markdown으로 작성하고 게시글 Front Matter를 넣지 않는다. `_config.yml`의 `exclude`에서 `docs/`와 루트 작업 지침·소개 문서를 제외한다. 빌드 제외는 접근 제어가 아니다.

루트 `google313bceb6ec280b2d.html`은 Search Console 소유권 유지용이다. 이름과 원문을 그대로 유지하고 Front Matter나 템플릿을 붙이지 않는다.

## 게시글 메타데이터

`layout: post`, `category: learning` 또는 `projects`, `title`, `tags`, 고유한 `share-description`을 사용한다. 설명문은 시리즈 번호 대신 독자가 얻을 답을 요약한다. 필요하면 `subtitle`, `css`를 지정한다. 시리즈는 정확히 같은 `series` 이름과 중복 없는 정수 `series_order`를 쓴다. `/series/`와 글의 시리즈 목차가 이 값에서 생성된다.

## 로컬 실행

저장소 루트에서 실행한다. 처음에는 [mise](https://mise.jdx.dev/)로 `mise.toml`에 지정된 Ruby를 설치하고 Bundler로 의존성을 설치한다.

```bash
mise install
mise exec -- bundle install
```

초안까지 확인할 때는 해당 [작업 공간](workflow.md#작업-공간) 루트에서 서버를 실행한다. 브라우저에서 <http://127.0.0.1:4000/>을 연다. 다른 세션이 `4000`을 사용하면 `ss -ltn` 등으로 빈 포트를 확인해 `--port 4001`처럼 바꾸고 실제 주소를 안내한다. `_config.yml` 변경 후에는 자신의 서버만 재시작한다.

```bash
mise exec -- bundle exec jekyll serve --drafts --host 127.0.0.1 --port 4000
```

## 빌드와 검토

```bash
mise exec -- bundle exec jekyll build
mise exec -- bundle exec jekyll build --drafts -d "$(mktemp -d)"
```

기본 출력은 `_site/`다. 실행 중인 미리보기가 같은 경로를 쓰면 일반 빌드도 별도 임시 경로에 `-d`로 출력한다. 두 결과를 섞지 않는다. 일반 빌드에 초안·운영 문서가 없는지 확인한다. 변경한 화면의 코드·링크·모바일 레이아웃을 확인하고 그림이 있으면 [브라우저 검토](writing/visuals.md#브라우저에서-확인하기)를 적용한다.
