import {questGuideSections, resolveQuestGuideLayout} from './core/ui/quest_guide.mjs';

function createGroup(category, label, items, emptyText) {
  const section = document.createElement('section');
  section.className = 'quest-guide-group';
  section.dataset.category = category;

  const heading = document.createElement('h3');
  heading.className = 'quest-guide-group-title';
  const dot = document.createElement('span');
  dot.className = 'quest-guide-dot';
  dot.setAttribute('aria-hidden', 'true');
  heading.append(dot, document.createTextNode(label));
  section.append(heading);

  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'quest-guide-empty';
    empty.textContent = emptyText;
    section.append(empty);
    return section;
  }

  const list = document.createElement('ul');
  list.className = 'quest-guide-list';
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'quest-guide-item';
    li.dataset.questId = item.id;
    li.dataset.status = item.status;

    const subItems = Array.isArray(item.subItems) ? item.subItems : [];
    const summaryText = item.summary || item.text || '';

    if (category === 'main') {
      const summary = document.createElement('p');
      summary.className = 'quest-guide-summary';
      summary.textContent = summaryText;
      li.append(summary);
    } else {
      const name = document.createElement('div');
      name.className = 'quest-guide-name';
      name.textContent = item.name;
      li.append(name);
      if (!item.hideSummary && summaryText) {
        const summary = document.createElement('p');
        summary.className = 'quest-guide-summary';
        summary.textContent = summaryText;
        li.append(summary);
      }
      if (subItems.length) {
        const subList = document.createElement('ul');
        subList.className = 'quest-guide-sublist';
        for (const sub of subItems) {
          const subLi = document.createElement('li');
          subLi.className = 'quest-guide-subitem';
          subLi.dataset.questId = sub.id;
          subLi.dataset.status = sub.status;
          subLi.textContent = `· ${sub.summary || sub.text || ''}`;
          subList.append(subLi);
        }
        li.append(subList);
      }
    }
    list.append(li);
  }
  section.append(list);
  return section;
}

export class QuestGuideView {
  constructor({root, screen, document = globalThis.document, window = globalThis.window}) {
    this.root = root;
    this.screen = screen;
    this.document = document;
    this.window = window;
    this.visible = false;
    this.signature = '';
    this.disposed = false;

    this.body = document.createElement('div');
    this.body.className = 'quest-guide-body';
    this.root.replaceChildren(this.body);

    this.onLayout = () => this.updateLayout();
    this.window?.addEventListener?.('resize', this.onLayout);
    this.document?.addEventListener?.('fullscreenchange', this.onLayout);

    if (typeof ResizeObserver === 'function' && this.screen) {
      this.resizeObserver = new ResizeObserver(this.onLayout);
      this.resizeObserver.observe(this.screen);
    }
    if (typeof MutationObserver === 'function' && this.document?.documentElement) {
      this.mutationObserver = new MutationObserver(this.onLayout);
      this.mutationObserver.observe(this.document.documentElement, {
        attributes: true,
        attributeFilter: ['data-native-fullscreen', 'data-release'],
      });
    }
  }

  setVisible(visible) {
    this.visible = Boolean(visible);
    this.root.hidden = !this.visible;
    if (this.visible) this.updateLayout();
  }

  render(journal = []) {
    const {main, side} = questGuideSections(journal);
    const nextSignature = JSON.stringify({
      main: main.map(item => [item.id, item.stage, item.status, item.summary]),
      side: side.map(item => [
        item.id,
        item.stage,
        item.status,
        item.hideSummary ? '' : item.summary,
        (item.subItems ?? []).map(sub => [sub.id, sub.stage, sub.status, sub.summary]),
      ]),
    });
    if (nextSignature === this.signature) return;
    this.signature = nextSignature;
    const groups = [createGroup('main', '主线', main, '当前无待办主线')];
    if (side.length) groups.push(createGroup('side', '支线', side));
    this.body.replaceChildren(...groups);
  }

  updateLayout() {
    if (this.disposed || !this.visible || !this.screen) return;
    const docEl = this.document?.documentElement;
    const screenRect = this.screen.getBoundingClientRect();
    if (!screenRect.width || !screenRect.height) return;

    const browserScreenFullscreen = this.document?.fullscreenElement === this.screen;
    const release = docEl?.getAttribute('data-release') === '1';
    const fullscreen = Boolean(
      docEl?.hasAttribute('data-native-fullscreen') ||
      browserScreenFullscreen ||
      this.document?.fullscreenElement
    );
    const gameWidth = Math.min(screenRect.width, screenRect.height * 4 / 3);
    const innerGutter = Math.max(0, (screenRect.width - gameWidth) / 2);
    const leftGutter = browserScreenFullscreen ? innerGutter : screenRect.left;
    const viewportHeight = this.window?.innerHeight || screenRect.height;

    const layout = resolveQuestGuideLayout({
      fullscreen,
      release,
      leftGutter,
      screenWidth: browserScreenFullscreen ? gameWidth : screenRect.width,
      screenHeight: screenRect.height,
      viewportHeight,
    });

    this.root.dataset.mode = layout.mode;
    this.root.style.setProperty('--quest-guide-width', `${layout.width}px`);
    this.root.style.setProperty('--quest-guide-left', `${layout.left}px`);
    this.root.style.setProperty('--quest-guide-max-height', `${layout.maxHeight}px`);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.window?.removeEventListener?.('resize', this.onLayout);
    this.document?.removeEventListener?.('fullscreenchange', this.onLayout);
    this.resizeObserver?.disconnect();
    this.mutationObserver?.disconnect();
  }
}
