# 독립 작업과 Pull Request

## 작업 공간

**게시글 1편마다 새 worktree 1개, 작업 브랜치 1개, PR 1개를 사용한다.** 같은 세션에서도 글마다 작업 공간을 분리한다.

- 특정 주제나 시리즈 편을 게시글로 준비하기 시작하면 아래 절차로 전용 worktree를 먼저 만든다. “5편 학습을 진행하자. 어떤 내용이지?”처럼 첫 요청이 질문이어도 해당한다. 파일을 쓰거나 초안을 요청할 때까지 미루지 않는다.
- 같은 글의 학습·집필·검토·발행은 해당 작업의 전용 worktree와 브랜치에서 이어간다. 이미 열린 PR이 있으면 그 PR을 갱신한다. PR은 요청받은 시점에 연다.
- 같은 세션에서 다음 편을 시작하거나 한 편을 두 편으로 나누면 추가하는 글마다 새 작업 공간을 만든다. 하네스 변경도 게시글과 분리해 별도 worktree·브랜치·PR로 진행한다.
- 게시글 준비와 무관한 개념 질문이나 기존 글을 읽고 검토만 하는 경우는 새 worktree가 필요 없다. 이후 집필이나 수정으로 범위가 바뀌면 그 시점에 작업 공간을 확보한다.

1. `git status -sb -uall`, `git worktree list`, `paseo workspace ls --json`으로 실제 경로와 브랜치, 다른 세션의 작업을 확인한다. 기존 변경의 소유자가 불분명하면 그 경로에서 수정하지 않는다.
2. 새 작업은 **원본 저장소 루트**에서 아래 예시의 이름을 바꿔 시작한다. `post/<slug>`, `docs/<topic>`, `fix/<topic>`처럼 브랜치를 구분하고 worktree 이름도 겹치지 않게 한다.

```bash
git fetch origin master
paseo workspace create --path "$PWD" --isolation worktree \
  --mode branch-off --base origin/master \
  --new-branch post/example-topic --worktree-slug post-example-topic \
  --title '예시 주제 집필' --json
```

3. 응답의 `workspaceId`와 `cwd`를 확인한다. **생성해도 현재 셸이나 Agent가 자동으로 이동하지 않는다.** Paseo에서 새 워크스페이스를 열어 세션을 시작하거나, 기존 세션의 도구가 지원하면 반환된 `cwd`를 모든 명령·편집의 기준 경로로 지정한다. `git -C <cwd> status -sb -uall`로 브랜치를 확인하고 그 경로의 `AGENTS.md`를 적용한다. 사용자에게 작업 대상과 확인한 브랜치·worktree 경로를 알려 현재 세션의 시작 폴더와 구분할 수 있게 한다. 생성에 실패하면 멈추고 알린다.
4. `origin/master`에는 다른 worktree의 미커밋 초안과 아직 병합되지 않은 규칙이 없다. 필요한 선행 PR이 있다면 병합 후 최신 기준으로 시작한다. 다른 세션의 파일을 임의 복사하거나 `stash`, `reset`, `clean`으로 정리하지 않는다.

## 병렬 작업의 경계

- 한 게시글은 해당 원고·전용 그림·필요한 시리즈 항목만 바꾼다. 공통 레이아웃·렌더러·집필 규칙의 독립적인 변경은 별도 `fix/` 또는 `docs/` 작업으로 분리한다. 여러 글에서 같은 컴포넌트가 필요하면 공통 PR을 먼저 병합한다.
- 파일은 격리돼도 병합 충돌은 가능하다. 같은 시리즈는 편 번호와 맡을 절을 먼저 정한다. 계획 전체 재정렬이나 같은 규칙 문단 수정은 순차 반영한다. PR 전에 최신 기준에서 slug·`series_order` 중복과 관련 링크를 다시 확인한다.
- 미리보기는 [로컬 실행](site.md#로컬-실행)을 따른다. worktree마다 `_site/`는 다르지만 호스트의 포트는 공유한다. 이미 사용 중인 서버를 종료하거나 그 결과로 다른 브랜치를 검증하지 않는다.

## 커밋과 PR

- 커밋 전 브랜치가 자신의 작업 브랜치인지 확인한다. `git add -- <대상 경로...>`로 파일을 지정한 뒤 `git diff --cached --check`와 `git diff --cached`로 실제 내용을 검토한다. 다른 작업이 스테이징돼 있으면 중단한다. 커밋 요청만 받았다면 여기서 커밋하고 브랜치·경로·해시를 보고한다.
- 원격 반영 전 `git fetch origin master` 후 `git log --oneline HEAD..origin/master`와 `git diff --stat origin/master...HEAD`를 확인한다. 기준이 바뀌면 깨끗한 전용 브랜치에서 `git merge origin/master`로 통합하고 다시 검토·빌드한다. 다른 글이나 규칙을 덮어쓰지 말고 해결 방향이 모호하면 사용자에게 확인한다. 강제 푸시하지 않는다.
- 푸시 요청은 작업 브랜치에만 적용한다. PR 요청은 필요 시 해당 브랜치 푸시까지 포함한다. `upstream`이나 CLI 기본 저장소에 의존하지 않고 대상 저장소와 base를 명시한다. 아래는 작업 브랜치에서 PR을 여는 예시다.

```bash
branch=$(git branch --show-current) &&
  test -n "$branch" && test "$branch" != master &&
  git push -u origin "HEAD:refs/heads/$branch" &&
  gh pr create --repo twotwobread/twotwobread.github.io \
    --base master --head "$branch" --title '변경 요약' --body '변경 이유, 검증 결과, 미확인 사항'
```

- 같은 작업에 열린 PR이 있으면 같은 브랜치에 후속 커밋을 푸시한다. `gh pr checks <번호> --repo twotwobread/twotwobread.github.io`로 검사 상태를 확인한다. PR 생성·검사 성공과 병합·Pages 배포는 각각 별개다.

## 병합과 정리

병합은 명시적으로 요청받은 경우에만 PR을 통해 수행한다. **초안 병합 요청을 받으면 PR 생성·병합 전에 [발행 절차](publishing.md)를 먼저 적용한다.** 이미 열린 PR을 병합할 때도 해당 글의 최종 변경 파일을 확인한다.

### 병합 후 자동 정리

병합을 맡은 에이전트는 아래 확인을 마치면 별도 정리 요청을 기다리지 않고 **방금 병합한 PR의 전용 작업 공간과 작업 브랜치만** 정리한다. 사용자가 유지를 요청했거나 PR 개설까지만 요청했다면 정리하지 않는다. 다른 병합 완료 작업을 일괄 정리하지 않는다.

1. **병합과 배포를 확인한다.** `gh pr view <번호> --repo twotwobread/twotwobread.github.io --json state,baseRefName,headRefName,headRefOid,mergeCommit`으로 `master`에 병합된 PR인지 확인한다. 배포가 있는 변경은 해당 병합 커밋의 Pages 성공까지 기다린다. 게시글 발행은 [공개 URL 검증](publishing.md#발행-절차)까지 마친다.
2. **원본 저장소를 동기화한다.** 원본이 `master`이고 사용자 변경이나 로컬 전용 커밋이 없을 때만 원본 루트에서 `git pull --ff-only origin master`를 실행한다. 병합 커밋이 최신 `origin/master`에 포함됐는지 확인한다. 다른 세션의 체크아웃은 변경하지 않는다.
3. **남은 작업을 확인한다.** `git worktree list`와 `paseo workspace ls --background --json`에서 해당 작업의 `workspaceId`, `cwd`, 브랜치를 대조한다. `isolation: worktree`인 전용 공간만 대상으로 한다. `git -C <cwd> status -sb -uall`로 미커밋·미추적 변경을 확인한다. 로컬 HEAD가 PR의 `headRefOid`와 같고, `git ls-remote --heads origin refs/heads/<작업브랜치>` 결과도 같은 커밋이거나 이미 삭제된 상태여야 한다. 조회 실패를 삭제로 간주하지 않는다. 같은 저장소의 전용 브랜치인지, 다른 열린 PR의 head나 base로 쓰이지 않는지도 확인한다.
4. **사용 중인 세션을 보호한다.** `paseo ls --global --background --json`과 `paseo terminal ls --workspace <workspaceId> --json`으로 소속 에이전트와 터미널을 확인한다. 같은 경로를 참조하는 다른 workspace, 사용 중인 세션·터미널 또는 보존할 파일이 있으면 정리하지 않는다. 현재 실행 중인 에이전트가 대상 workspace 소속이면 스스로 보관하지 않는다. 이 작업에서 직접 띄운 미리보기만 종료한다.

한 단계라도 실패하거나 대상이 불분명하면 정리를 보류하고 이유와 남은 작업을 알린다. 확인이 끝났다면 **대상 worktree 밖의 원본 저장소**에서 다음 순서로 진행한다.

1. `paseo workspace archive <workspaceId>`로 정확히 해당 공간만 보관한다. 소속 에이전트와 터미널도 보관되며, 마지막 활성 참조가 사라지면 Paseo가 관리하는 worktree가 제거된다. `paseo workspace ls --background --json`과 `git worktree list`에서 제거를 확인한다. 남아 있으면 수동으로 강제 제거하지 않고 중단한다.
2. 같은 저장소의 전용 작업 브랜치만 정리한다. `master`나 공유 브랜치는 삭제하지 않는다. 남은 브랜치가 여전히 PR의 `headRefOid`를 가리키는지 다시 확인한다. 다른 열린 PR이 사용하거나 새 커밋이 있으면 보존한다. 원격에 남아 있으면 `git push origin --delete <작업브랜치>`로 정리하고, 로컬에 남아 있으면 `git branch -d <작업브랜치>`를 사용한다. 삭제가 거부되면 강제 삭제하지 않는다.
3. `git branch --list <작업브랜치>`와 원격 조회로 결과를 확인한다. 병합·배포 결과와 함께 보관한 공간, 정리한 브랜치, 보류한 항목과 이유를 보고한다.
