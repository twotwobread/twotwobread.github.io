'use strict';

const search = document.querySelector('#search');
if (search && search.showModal) {
  const open = document.querySelector('#open-search');
  const input = search.querySelector('input');
  const results = search.querySelector('.results');
  let posts;
  function filter() {
    const query = input.value.trim().toLowerCase();
    results.replaceChildren();
    for (const post of posts) {
      if (![post.title, post.summary, post.tags].join(' ').toLowerCase().includes(query)) continue;
      const a = document.createElement('a');
      a.href = post.url;
      a.textContent = post.title;
      results.append(a);
    }
    if (!results.children.length) results.textContent = '일치하는 글이 없습니다.';
  }
  open.hidden = false;
  open.addEventListener('click', async () => {
    search.showModal();
    input.select();
    if (posts) return;
    results.textContent = '글 목록을 불러오는 중…';
    try {
      const response = await fetch(search.dataset.src);
      if (!response.ok) throw Error(response.status);
      posts = await response.json();
      input.addEventListener('input', filter);
      filter();
    } catch {
      results.textContent = '글 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.';
    }
  });
  search.addEventListener('click', event => {
    if (event.target === search) search.close();
  });
}

const toc = document.querySelector('.toc');
const headings = [...document.querySelectorAll('.blog-post h2[id]')];
if (toc && headings.length > 1) {
  const list = document.createElement('div');
  list.append(toc.querySelector('b'));
  const links = headings.map(heading => {
    const a = document.createElement('a');
    a.href = '#' + encodeURIComponent(heading.id);
    a.textContent = heading.textContent;
    list.append(a);
    return a;
  });
  toc.append(list);
  toc.hidden = false;
  let current;
  function updateSection() {
    const index = headings.findLastIndex(heading => heading.getBoundingClientRect().top <= 110);
    const active = links[Math.max(0, index)];
    if (current === active) return;
    current?.removeAttribute('aria-current');
    active.setAttribute('aria-current', 'location');
    current = active;
  }
  updateSection();
  window.addEventListener('scroll', updateSection, { passive: true });
}

if (navigator.clipboard) {
  for (const code of document.querySelectorAll('.blog-post pre > code')) {
    const pre = code.parentElement;
    const wrapper = code.closest('[class*="language-"]');
    const language = wrapper?.className.match(/language-([\w-]+)/)?.[1];
    const tools = document.createElement('div');
    tools.className = 'code-tools';
    tools.textContent = language || 'code';
    const copy = document.createElement('button');
    copy.textContent = '복사';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code.textContent);
        copy.textContent = '복사됨';
      } catch {
        copy.textContent = '복사 실패';
      }
      setTimeout(() => { copy.textContent = '복사'; }, 1800);
    });
    tools.append(copy);
    pre.classList.add('with-tools');
    pre.before(tools);
  }
}
