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

// Keep the Markdown block readable if the CDN or an individual diagram fails.
const diagrams = document.querySelectorAll('.blog-post pre > code.language-mermaid');
if (diagrams.length) {
  const script = document.createElement('script');
  script.src = 'https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.min.js';
  script.integrity = 'sha384-EOXBFmc3gx5mb+vn0vPvvGqACToJD24hhacX5Yx+8NUUQrHIle/Qi5Bg9o3zKwW2';
  script.crossOrigin = 'anonymous';
  script.onload = async () => {
    const { mermaid } = window;
    mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
      theme: 'base', htmlLabels: false,
      themeVariables: {
        fontFamily: 'system-ui, sans-serif', primaryColor: '#f5f6f8',
        primaryTextColor: '#182331', primaryBorderColor: '#93a5bc', lineColor: '#566578',
        actorBkg: '#f5f6f8', actorBorder: '#93a5bc', actorTextColor: '#182331',
        actorLineColor: '#93a5bc', signalColor: '#215fc5', signalTextColor: '#182331'
      },
      flowchart: { nodeSpacing: 22, rankSpacing: 36, padding: 12, subGraphTitleMargin: { top: 8, bottom: 10 } },
      sequence: { width: 108, height: 42, actorMargin: 66, mirrorActors: false }
    });
    await document.fonts.ready;
    for (const [index, code] of diagrams.entries()) {
      try {
        const { svg } = await mermaid.render(`diagram-${index}`, code.textContent.trim());
        const figure = document.createElement('figure');
        figure.className = 'post-diagram';
        figure.innerHTML = svg;
        const width = figure.querySelector('svg').viewBox.baseVal.width;
        figure.style.setProperty('--diagram-width', `${width}px`);
        const pre = code.parentElement;
        const tools = pre.previousElementSibling;
        const source = document.createElement('details');
        source.innerHTML = '<summary>Mermaid 원문</summary>';
        const zoom = document.createElement('button');
        zoom.type = 'button';
        zoom.className = 'diagram-zoom';
        zoom.textContent = '확대';
        zoom.setAttribute('aria-pressed', 'false');
        zoom.addEventListener('click', () => {
          const expanded = figure.classList.toggle('expanded');
          zoom.setAttribute('aria-pressed', String(expanded));
          zoom.textContent = expanded ? '화면에 맞추기' : '확대';
          figure.scrollLeft = 0;
        });
        pre.before(figure, zoom, source);
        if (tools?.classList.contains('code-tools')) source.append(tools);
        source.append(pre);
      } catch (error) {
        console.warn('Mermaid 렌더링 실패', error);
      }
    }
  };
  document.head.append(script);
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
