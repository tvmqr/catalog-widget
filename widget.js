/**
 * CatalogWidget — автономный веб-компонент витрины/каталога без сборщиков и зависимостей.
 * Инкапсулирует разметку и стили в Shadow DOM, чтобы внешние каскады CMS/лендинга
 * не ломали сетку и контролы виджета.
 */
class CatalogWidget extends HTMLElement {
  // Реактивная конфигурация через data-атрибуты (тема, акцент, валюта, источник данных).
  static get observedAttributes() {
    return ['data-api-url', 'data-currency', 'data-theme', 'data-accent', 'data-per-page'];
  }

  constructor() {
    super();
    // open позволяет внешним тестам/диагностике инспектировать дерево при необходимости,
    // но сохраняет полную изоляцию CSS-каскада.
    this.attachShadow({ mode: 'open' });
    this.cacheTtlMs = 3 * 60 * 1000;
    this._searchTimer = null;
    this._submitTimer = null;
    this._handleKeyDown = this._handleKeyDown.bind(this);
    this._handlePopState = this._handlePopState.bind(this);

    // Восстанавливаем фильтры из query string до первого рендера, чтобы лендинги из рекламы
    // открывались сразу на нужном срезе каталога.
    const urlFilters = this.readUrlFilters();
    this.state = {
      items: [],
      loading: true,
      error: null,
      selectedItem: null,
      modalMode: 'detail',
      leadForm: { qty: 1, plan: 'standard', name: '', contact: '', error: '', submitting: false, sent: false },
      search: urlFilters.q,
      category: urlFilters.cat,
      onlyInStock: urlFilters.stock,
      sort: urlFilters.sort,
      visibleCount: 6,
      shellBuilt: false,
    };
  }

  connectedCallback() {
    this.config = this.readConfig();
    this.state.visibleCount = this.config.perPage;

    // Делегирование на shadowRoot переживает точечные перерисовки сетки и модалки.
    this.shadowRoot.addEventListener('click', (e) => this._handleClick(e));
    this.shadowRoot.addEventListener('input', (e) => this._handleInput(e));
    this.shadowRoot.addEventListener('change', (e) => this._handleChange(e));
    this.shadowRoot.addEventListener('submit', (e) => this._handleSubmit(e));
    window.addEventListener('keydown', this._handleKeyDown);
    window.addEventListener('popstate', this._handlePopState);

    this.render();
    this.loadData();
  }

  attributeChangedCallback(name, oldValue, newValue) {
    if (oldValue === newValue || !this.isConnected) return;
    const prevApi = this.config ? this.config.apiUrl : null;
    this.config = this.readConfig();

    // При смене эндпоинта обходим кэш, чтобы не показать данные от старого источника.
    if (name === 'data-api-url' && prevApi !== this.config.apiUrl) {
      this.loadData({ forceRefresh: true });
      return;
    }
    this.state.shellBuilt = false;
    this.render();
    this.bindImageLoaders();
  }

  disconnectedCallback() {
    clearTimeout(this._searchTimer);
    clearTimeout(this._submitTimer);
    window.removeEventListener('keydown', this._handleKeyDown);
    window.removeEventListener('popstate', this._handlePopState);
  }

  readConfig() {
    const perPage = parseInt(this.getAttribute('data-per-page'), 10);
    return {
      apiUrl: this.getAttribute('data-api-url') || 'catalog.json',
      currency: this.getAttribute('data-currency') || '₽',
      theme: this.getAttribute('data-theme') || 'dark',
      accent: this.getAttribute('data-accent') || '#7c6cff',
      perPage: Number.isFinite(perPage) && perPage > 0 ? perPage : 6,
    };
  }

  readUrlFilters() {
    const params = new URLSearchParams(window.location.search);
    const sortRaw = params.get('sort');
    const sort = ['price_asc', 'price_desc'].includes(sortRaw) ? sortRaw : 'default';
    return { cat: params.get('cat') || 'all', q: params.get('q') || '', stock: params.get('stock') === '1', sort };
  }

  syncUrlFilters() {
    const url = new URL(window.location.href);
    const params = url.searchParams;
    if (this.state.category && this.state.category !== 'all') params.set('cat', this.state.category);
    else params.delete('cat');
    if (this.state.search.trim()) params.set('q', this.state.search.trim());
    else params.delete('q');
    if (this.state.onlyInStock) params.set('stock', '1');
    else params.delete('stock');
    if (this.state.sort && this.state.sort !== 'default') params.set('sort', this.state.sort);
    else params.delete('sort');
    const nextSearch = params.toString();
    // replaceState не засоряет историю браузера на каждом клике по фильтру.
    window.history.replaceState(null, '', `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`);
  }

  emitLeadEvent(stage, extra = {}) {
    const item = this.state.selectedItem;
    if (!item) return;
    // composed: true пробивает границу Shadow DOM, чтобы GTM/Метрика/CRM ловили лиды на document.
    this.dispatchEvent(new CustomEvent('catalog:lead', {
      bubbles: true,
      composed: true,
      detail: {
        stage,
        itemId: item.id,
        title: item.title,
        category: item.category || null,
        unitPrice: Number(item.price) || 0,
        currency: this.config.currency,
        qty: this.state.leadForm.qty,
        plan: this.state.leadForm.plan,
        totalPrice: this.getLeadTotal(),
        ...extra,
      },
    }));
  }

  getPlanMultiplier(plan) {
    if (plan === 'pro') return 1.35;
    if (plan === 'enterprise') return 1.8;
    return 1;
  }

  getLeadTotal() {
    const item = this.state.selectedItem;
    if (!item) return 0;
    return Math.round((Number(item.price) || 0) * this.getPlanMultiplier(this.state.leadForm.plan) * this.state.leadForm.qty);
  }

  _handlePopState() {
    const f = this.readUrlFilters();
    this.state.category = f.cat;
    this.state.search = f.q;
    this.state.onlyInStock = f.stock;
    this.state.sort = f.sort;
    this.state.visibleCount = this.config.perPage;
    this.syncControlsDom();
    this.renderCatalogSection();
    this.bindImageLoaders();
  }

  _handleKeyDown(e) {
    if (e.key === 'Escape' && this.state.selectedItem) this.closeModal();
  }

  _handleInput(e) {
    const searchInput = e.target.closest('[data-role="search"]');
    if (searchInput) {
      const val = searchInput.value;
      clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => {
        this.state.search = val;
        this.state.visibleCount = this.config.perPage;
        this.syncUrlFilters();
        this.renderCatalogSection();
        this.bindImageLoaders();
      }, 250);
      return;
    }

    // Обновляем поля формы без перерендера модалки, чтобы не терять фокус и каретку.
    const field = e.target.closest('[data-field]');
    if (field && this.state.selectedItem) {
      const key = field.getAttribute('data-field');
      this.state.leadForm[key] = field.value;
      if (this.state.leadForm.error) {
        this.state.leadForm.error = '';
        this.updateModalError('');
      }
    }
  }

  _handleChange(e) {
    const stockInput = e.target.closest('[data-role="stock"]');
    if (stockInput) {
      this.state.onlyInStock = stockInput.checked;
      this.state.visibleCount = this.config.perPage;
      this.syncUrlFilters();
      this.renderCatalogSection();
      this.bindImageLoaders();
      return;
    }

    const sortSelect = e.target.closest('[data-role="sort"]');
    if (sortSelect) {
      this.state.sort = sortSelect.value;
      this.syncUrlFilters();
      this.renderCatalogSection();
      this.bindImageLoaders();
      return;
    }

    const planSelect = e.target.closest('[data-field="plan"]');
    if (planSelect && this.state.selectedItem) {
      this.state.leadForm.plan = planSelect.value;
      this.updateModalTotal();
    }
  }

  _handleClick(e) {
    const retryBtn = e.target.closest('[data-action="retry"]');
    if (retryBtn) { this.loadData({ forceRefresh: true }); return; }

    const clearSearchBtn = e.target.closest('[data-action="clear-search"]');
    if (clearSearchBtn) {
      clearTimeout(this._searchTimer);
      this.state.search = '';
      this.state.visibleCount = this.config.perPage;
      const input = this.shadowRoot.querySelector('[data-role="search"]');
      if (input) input.value = '';
      this.syncUrlFilters();
      this.renderCatalogSection();
      this.bindImageLoaders();
      return;
    }

    const catBtn = e.target.closest('[data-action="category"]');
    if (catBtn) {
      this.state.category = catBtn.getAttribute('data-cat') || 'all';
      this.state.visibleCount = this.config.perPage;
      this.syncUrlFilters();
      this.renderCatalogSection();
      this.bindImageLoaders();
      return;
    }

    const resetBtn = e.target.closest('[data-action="reset-filters"]');
    if (resetBtn) {
      clearTimeout(this._searchTimer);
      this.state.search = '';
      this.state.category = 'all';
      this.state.onlyInStock = false;
      this.state.sort = 'default';
      this.state.visibleCount = this.config.perPage;
      this.syncControlsDom();
      this.syncUrlFilters();
      this.renderCatalogSection();
      this.bindImageLoaders();
      return;
    }

    const showMoreBtn = e.target.closest('[data-action="show-more"]');
    if (showMoreBtn) {
      this.state.visibleCount += this.config.perPage;
      this.renderCatalogSection();
      this.bindImageLoaders();
      return;
    }

    const closeBtn = e.target.closest('[data-action="close-modal"]');
    const backdrop = e.target.classList && e.target.classList.contains('modal-backdrop');
    if (closeBtn || backdrop) { this.closeModal(); return; }

    const backToDetailBtn = e.target.closest('[data-action="back-to-detail"]');
    if (backToDetailBtn) { this.state.modalMode = 'detail'; this.renderModal(); return; }

    const qtyBtn = e.target.closest('[data-action="qty"]');
    if (qtyBtn && this.state.selectedItem) {
      const delta = Number(qtyBtn.getAttribute('data-delta')) || 0;
      this.state.leadForm.qty = Math.min(20, Math.max(1, this.state.leadForm.qty + delta));
      const qtyVal = this.shadowRoot.querySelector('[data-role="qty-val"]');
      if (qtyVal) qtyVal.textContent = String(this.state.leadForm.qty);
      this.updateModalTotal();
      return;
    }

    const orderBtn = e.target.closest('[data-action="order"]');
    if (orderBtn) {
      const id = orderBtn.getAttribute('data-id');
      const item = id ? this.state.items.find((i) => String(i.id) === String(id)) : this.state.selectedItem;
      if (item) this.openLeadModal(item);
      return;
    }

    const card = e.target.closest('.card[data-id]');
    if (card) {
      const id = card.getAttribute('data-id');
      const item = this.state.items.find((i) => String(i.id) === String(id));
      if (item) this.openDetailModal(item);
    }
  }

  _handleSubmit(e) {
    const form = e.target.closest('[data-role="lead-form"]');
    if (!form || !this.state.selectedItem) return;
    e.preventDefault();
    // Guard против двойного сабмита до завершения имитации запроса.
    if (this.state.leadForm.submitting) return;

    const name = this.state.leadForm.name.trim();
    const contact = this.state.leadForm.contact.trim();
    const phoneOrTgOk = /^(@[a-zA-Z0-9_]{3,}|https?:\/\/t\.me\/[a-zA-Z0-9_]{3,}|[+\d()\s-]{7,})$/.test(contact);

    if (name.length < 2) {
      this.state.leadForm.error = 'Укажите имя (минимум 2 символа).';
      this.updateModalError(this.state.leadForm.error);
      return;
    }
    if (!phoneOrTgOk) {
      this.state.leadForm.error = 'Введите корректный телефон или @username в Telegram.';
      this.updateModalError(this.state.leadForm.error);
      return;
    }

    this.state.leadForm.submitting = true;
    this.state.leadForm.error = '';
    this.renderModal();

    clearTimeout(this._submitTimer);
    this._submitTimer = setTimeout(() => {
      this.state.leadForm.submitting = false;
      this.state.leadForm.sent = true;
      this.emitLeadEvent('submit', { name, contact });
      this.renderModal();
    }, 600);
  }

  syncControlsDom() {
    const input = this.shadowRoot.querySelector('[data-role="search"]');
    if (input && input.value !== this.state.search) input.value = this.state.search;
    const stock = this.shadowRoot.querySelector('[data-role="stock"]');
    if (stock) stock.checked = this.state.onlyInStock;
    const sort = this.shadowRoot.querySelector('[data-role="sort"]');
    if (sort) sort.value = this.state.sort;
  }

  updateModalTotal() {
    const el = this.shadowRoot.querySelector('[data-role="lead-total"]');
    if (el) el.textContent = `${this.getLeadTotal()}${this.config.currency}`;
  }

  updateModalError(msg) {
    const el = this.shadowRoot.querySelector('[data-role="lead-error"]');
    if (el) el.textContent = msg;
  }

  getFilteredItems() {
    const q = this.state.search.trim().toLowerCase();
    let list = this.state.items.filter((item) => {
      if (this.state.category !== 'all' && item.category !== this.state.category) return false;
      if (this.state.onlyInStock && item.inStock === false) return false;
      if (!q) return true;
      const specsText = Array.isArray(item.specs) ? item.specs.join(' ') : '';
      const hay = `${item.title || ''} ${item.description || ''} ${item.category || ''} ${specsText}`.toLowerCase();
      return hay.includes(q);
    });
    if (this.state.sort === 'price_asc') list = [...list].sort((a, b) => Number(a.price) - Number(b.price));
    if (this.state.sort === 'price_desc') list = [...list].sort((a, b) => Number(b.price) - Number(a.price));
    return list;
  }

  openDetailModal(item) {
    this.state.selectedItem = item;
    this.state.modalMode = 'detail';
    this.renderModal();
  }

  openLeadModal(item) {
    this.state.selectedItem = item;
    this.state.modalMode = 'lead';
    this.state.leadForm = { qty: 1, plan: 'standard', name: '', contact: '', error: '', submitting: false, sent: false };
    this.renderModal();
    this.emitLeadEvent('open');
  }

  closeModal() {
    clearTimeout(this._submitTimer);
    this.state.selectedItem = null;
    this.state.modalMode = 'detail';
    this.renderModal();
  }

  escapeHtml(str = '') {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  getCacheKey() { return `catalog_widget_cache::${this.config.apiUrl}`; }

  readCache() {
    try {
      const raw = sessionStorage.getItem(this.getCacheKey());
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.items) || typeof parsed.savedAt !== 'number') return null;
      if (Date.now() - parsed.savedAt > this.cacheTtlMs) { sessionStorage.removeItem(this.getCacheKey()); return null; }
      return parsed.items;
    } catch { return null; }
  }

  writeCache(items) {
    // sessionStorage может быть недоступен в строгих режимах приватности; падать из-за кэша нельзя.
    try { sessionStorage.setItem(this.getCacheKey(), JSON.stringify({ savedAt: Date.now(), items })); } catch {}
  }

  getFallbackImageDataUri() {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500"><rect width="800" height="500" fill="#182035"/><path d="M260 320l95-115 72 88 55-62 118 145H260z" fill="#334166"/><circle cx="315" cy="175" r="34" fill="#4f6396"/><text x="400" y="405" text-anchor="middle" fill="#9fb0d8" font-family="sans-serif" font-size="24">Нет превью</text></svg>';
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  get styles() {
    const acc = this.config.accent;
    const isLight = this.config.theme === 'light';
    return `
      :host { display: block; font-family: 'Inter', 'Segoe UI', system-ui, -apple-system, sans-serif; box-sizing: border-box; color-scheme: ${isLight ? 'light' : 'dark'}; }
      *, *::before, *::after { box-sizing: inherit; }
      .widget-container { position: relative; padding: 24px; border-radius: 22px; background: ${isLight ? 'linear-gradient(160deg, #ffffff 0%, #eef2f8 100%)' : 'radial-gradient(circle at 12% 8%, rgba(124, 108, 255, 0.22), transparent 42%), radial-gradient(circle at 88% 18%, rgba(34, 211, 238, 0.16), transparent 45%), linear-gradient(160deg, #0b0e17 0%, #101524 55%, #0c101b 100%)'}; color: ${isLight ? '#0f172a' : '#f3f6ff'}; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.11)'}; box-shadow: ${isLight ? '0 18px 45px rgba(15, 23, 42, 0.08)' : '0 24px 70px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.12)'}; overflow: hidden; }
      @media (max-width: 640px) { .widget-container { padding: 14px; border-radius: 16px; } }
      .toolbar { display: flex; flex-direction: column; gap: 14px; margin-bottom: 20px; }
      .toolbar-top { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
      .search-box { position: relative; flex: 1 1 260px; display: flex; align-items: center; }
      .search-input { width: 100%; padding: 11px 38px 11px 14px; border-radius: 12px; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(255, 255, 255, 0.16)'}; background: ${isLight ? '#ffffff' : 'rgba(20, 26, 43, 0.72)'}; color: inherit; font-size: 14px; outline: none; }
      .search-input:focus { border-color: ${acc}; }
      .clear-btn { position: absolute; right: 8px; border: none; background: transparent; color: ${isLight ? '#475569' : '#9fb0d8'}; font-size: 18px; line-height: 1; cursor: pointer; padding: 4px 6px; }
      .stock-toggle { display: inline-flex; align-items: center; gap: 8px; padding: 10px 14px; border-radius: 12px; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.14)'}; background: ${isLight ? '#ffffff' : 'rgba(20, 26, 43, 0.65)'}; font-size: 13px; font-weight: 500; cursor: pointer; user-select: none; }
      .sort-select { padding: 11px 14px; border-radius: 12px; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(255, 255, 255, 0.16)'}; background: ${isLight ? '#ffffff' : '#141a2b'}; color: inherit; font-size: 13px; cursor: pointer; outline: none; }
      .cats-bar { display: flex; flex-wrap: wrap; gap: 8px; }
      .cat-chip { display: inline-flex; align-items: center; gap: 6px; padding: 7px 13px; border-radius: 999px; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.14)'}; background: ${isLight ? '#ffffff' : 'rgba(20, 26, 43, 0.55)'}; color: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; }
      .cat-chip.is-active { background: ${acc}; border-color: ${acc}; color: #ffffff; }
      .cat-count { font-size: 11px; padding: 1px 6px; border-radius: 999px; background: rgba(255, 255, 255, 0.16); }
      .catalog-grid { position: relative; z-index: 1; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 20px; }
      @media (max-width: 1024px) { .catalog-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      @media (max-width: 640px) { .catalog-grid { grid-template-columns: minmax(0, 1fr); gap: 14px; } }
      .card, .skeleton-card { position: relative; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.1)' : 'rgba(255, 255, 255, 0.12)'}; border-radius: 18px; display: flex; flex-direction: column; padding: 16px; background: ${isLight ? 'rgba(255, 255, 255, 0.88)' : 'rgba(20, 26, 43, 0.62)'}; backdrop-filter: blur(18px) saturate(150%); -webkit-backdrop-filter: blur(18px) saturate(150%); min-width: 0; cursor: pointer; transition: transform 0.22s ease, border-color 0.22s ease; }
      @media (max-width: 640px) { .card, .skeleton-card { padding: 13px; border-radius: 14px; } }
      .card:hover { transform: translateY(-4px); border-color: ${acc}; }
      .media-box { position: relative; width: 100%; aspect-ratio: 16 / 10; border-radius: 12px; overflow: hidden; margin-bottom: 12px; background: ${isLight ? '#dde4ee' : '#262d42'}; flex-shrink: 0; }
      .media-box::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent 0%, rgba(255, 255, 255, 0.18) 50%, transparent 100%); transform: translateX(-100%); animation: shimmer 1.45s infinite; opacity: 1; transition: opacity 0.28s ease; pointer-events: none; }
      .media-box.is-loaded::after { opacity: 0; animation: none; }
      .media-box img { width: 100%; height: 100%; object-fit: cover; display: block; opacity: 0; transition: opacity 0.28s ease; }
      .media-box.is-loaded img { opacity: 1; }
      @keyframes shimmer { 100% { transform: translateX(100%); } }
      .badge { position: absolute; top: 10px; left: 10px; z-index: 2; padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; color: #ffffff; background: ${acc}; }
      .meta-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; font-size: 12px; }
      .cat-tag { color: ${isLight ? '#475569' : '#9fb0d8'}; font-weight: 600; }
      .stock-pill { padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
      .stock-pill.in-stock { background: rgba(16, 185, 129, 0.16); color: ${isLight ? '#047857' : '#6ee7b7'}; }
      .stock-pill.out-stock { background: rgba(244, 63, 94, 0.16); color: ${isLight ? '#be123c' : '#fda4af'}; }
      .title-wrap { position: relative; height: 2.8em; margin-bottom: 10px; overflow: hidden; flex-shrink: 0; }
      .title-wrap h3 { margin: 0; font-size: 16.5px; line-height: 1.4; color: ${isLight ? '#0f172a' : '#f8faff'}; font-weight: 600; -webkit-mask-image: linear-gradient(to right, #000 74%, transparent 100%); mask-image: linear-gradient(to right, #000 74%, transparent 100%); }
      .desc-block { margin-bottom: 12px; flex-grow: 1; display: flex; flex-direction: column; justify-content: space-between; gap: 8px; }
      .desc-text { margin: 0; font-size: 13.5px; line-height: 1.5; color: ${isLight ? '#475569' : '#a8b3cf'}; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
      .more-btn { align-self: flex-start; background: transparent; color: ${isLight ? acc : '#67e8f9'}; border: none; padding: 0; font-size: 12.5px; font-weight: 600; cursor: pointer; text-decoration: none; }
      .specs-mini { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
      .specs-mini span { font-size: 11px; padding: 3px 8px; border-radius: 6px; background: ${isLight ? 'rgba(15, 23, 42, 0.06)' : 'rgba(255, 255, 255, 0.07)'}; color: ${isLight ? '#334155' : '#cbd5e1'}; }
      .price-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
      .price { font-weight: 700; color: ${isLight ? '#0f172a' : '#ffffff'}; font-size: 19px; }
      .old-price { font-size: 13px; color: ${isLight ? '#64748b' : '#7b87a6'}; text-decoration: line-through; }
      .order-btn { width: 100%; background: linear-gradient(135deg, ${acc} 0%, #22d3ee 145%); color: #ffffff; border: 1px solid rgba(255, 255, 255, 0.18); padding: 12px 14px; cursor: pointer; border-radius: 11px; font-weight: 600; font-size: 13.5px; }
      .order-btn:disabled { opacity: 0.65; cursor: not-allowed; }
      .more-wrap { display: flex; justify-content: center; margin-top: 22px; }
      .show-more-btn { padding: 11px 22px; border-radius: 12px; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.16)' : 'rgba(255, 255, 255, 0.18)'}; background: ${isLight ? '#ffffff' : 'rgba(20, 26, 43, 0.8)'}; color: inherit; font-size: 13.5px; font-weight: 600; cursor: pointer; }
      .skel-line { border-radius: 8px; background: ${isLight ? '#dde4ee' : '#262d42'}; position: relative; overflow: hidden; margin-bottom: 10px; }
      .skel-line::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent 0%, rgba(255, 255, 255, 0.14) 50%, transparent 100%); transform: translateX(-100%); animation: shimmer 1.45s infinite; }
      .skel-title { height: 22px; width: 84%; }
      .skel-text { height: 14px; width: 100%; }
      .skel-text.short { width: 68%; margin-bottom: 18px; }
      .skel-btn { height: 42px; width: 100%; margin-top: auto; margin-bottom: 0; border-radius: 11px; }
      .error, .empty { padding: 36px 20px; text-align: center; color: ${isLight ? '#be123c' : '#ff7b93'}; }
      .error .order-btn, .empty .order-btn { width: auto; padding: 10px 22px; margin-top: 12px; }
      .modal-backdrop { position: fixed; inset: 0; background: rgba(5, 8, 16, 0.72); backdrop-filter: blur(8px); display: none; align-items: center; justify-content: center; padding: 16px; z-index: 9999; }
      .modal-backdrop.is-open { display: flex; }
      .modal-shell { width: 100%; max-width: 580px; max-height: 90vh; display: flex; flex-direction: column; background: ${isLight ? '#ffffff' : 'rgba(18, 24, 41, 0.96)'}; color: ${isLight ? '#0f172a' : '#f3f6ff'}; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.16)'}; border-radius: 20px; overflow: hidden; }
      .modal-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px 22px; border-bottom: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.1)' : 'rgba(255, 255, 255, 0.1)'}; flex-shrink: 0; }
      .modal-title { margin: 0; font-size: 18px; line-height: 1.35; font-weight: 600; }
      .modal-close { display: inline-flex; align-items: center; justify-content: center; width: 38px; height: 38px; border-radius: 11px; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.14)'}; background: transparent; color: inherit; cursor: pointer; flex-shrink: 0; }
      .modal-body { padding: 22px; overflow-y: auto; overscroll-behavior: contain; }
      .modal-img { width: 100%; aspect-ratio: 16 / 9; object-fit: cover; border-radius: 14px; margin-bottom: 18px; background: #262d42; display: block; }
      .modal-desc { margin: 0 0 18px 0; font-size: 15px; line-height: 1.65; }
      .specs-list { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 20px 0; padding: 0; list-style: none; }
      .specs-list li { font-size: 12px; font-weight: 500; padding: 6px 12px; border-radius: 999px; background: rgba(124, 108, 255, 0.16); border: 1px solid rgba(124, 108, 255, 0.35); }
      .lead-form { display: flex; flex-direction: column; gap: 14px; }
      .lead-row { display: grid; grid-template-columns: 1fr auto; gap: 12px; align-items: end; }
      @media (max-width: 520px) { .lead-row { grid-template-columns: 1fr; } }
      .field-label { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; font-weight: 600; }
      .field-input { width: 100%; padding: 11px 13px; border-radius: 11px; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.18)' : 'rgba(255, 255, 255, 0.18)'}; background: ${isLight ? '#f8fafc' : 'rgba(11, 14, 23, 0.72)'}; color: inherit; font-size: 14px; outline: none; }
      .field-select { width: 100%; padding: 11px 13px; border-radius: 11px; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.18)' : 'rgba(255, 255, 255, 0.18)'}; background: ${isLight ? '#f8fafc' : 'rgba(11, 14, 23, 0.72)'}; color: inherit; font-size: 14px; outline: none; cursor: pointer; }
      .qty-box { display: inline-flex; align-items: center; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.18)' : 'rgba(255, 255, 255, 0.18)'}; border-radius: 11px; overflow: hidden; height: 42px; }
      .qty-btn { width: 38px; height: 100%; border: none; background: transparent; color: inherit; font-size: 18px; cursor: pointer; }
      .qty-val { min-width: 34px; text-align: center; font-weight: 700; font-size: 14px; }
      .lead-total-box { display: flex; justify-content: space-between; align-items: center; padding: 12px 14px; border-radius: 12px; background: rgba(124, 108, 255, 0.12); border: 1px solid rgba(124, 108, 255, 0.28); font-size: 14px; font-weight: 600; }
      .lead-error { min-height: 18px; color: #f43f5e; font-size: 12.5px; font-weight: 600; }
      .lead-actions { display: flex; gap: 10px; flex-wrap: wrap; }
      .ghost-btn { padding: 12px 16px; border-radius: 11px; border: 1px solid ${isLight ? 'rgba(15, 23, 42, 0.18)' : 'rgba(255, 255, 255, 0.18)'}; background: transparent; color: inherit; font-weight: 600; cursor: pointer; }
      .success-box { text-align: center; padding: 16px 6px; display: flex; flex-direction: column; gap: 12px; }
    `;
  }

  async loadData({ forceRefresh = false } = {}) {
    try {
      this.state.loading = true;
      this.state.error = null;
      this.renderCatalogSection();
      if (!forceRefresh) {
        const cached = this.readCache();
        if (cached) { this.state.items = cached; this.state.loading = false; this.renderCatalogSection(); this.bindImageLoaders(); return; }
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
      // no-store при forceRefresh гарантирует, что ретрай после 404/500 не вернёт старый кэш HTTP/прокси.
      const response = await fetch(this.config.apiUrl, { cache: forceRefresh ? 'no-store' : 'default' });
      if (!response.ok) throw new Error(`Ошибка загрузки каталога (HTTP ${response.status})`);
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error('Некорректный формат данных каталога');
      this.state.items = data;
      this.writeCache(data);
    } catch (err) {
      this.state.error = err.message || 'Ошибка загрузки данных';
    } finally {
      this.state.loading = false;
      this.renderCatalogSection();
      this.bindImageLoaders();
    }
  }

  bindImageLoaders() {
    const fallback = this.getFallbackImageDataUri();
    const boxes = this.shadowRoot.querySelectorAll('.media-box');
    boxes.forEach((box) => {
      const img = box.querySelector('img');
      if (!img) return;
      const markLoaded = () => box.classList.add('is-loaded');
      if (img.complete && img.naturalWidth > 0) { markLoaded(); }
      else {
        img.addEventListener('load', markLoaded, { once: true });
        img.addEventListener('error', () => {
          // Флаг предотвращает зацикливание error -> fallback -> error.
          if (img.dataset.fallbackApplied) { markLoaded(); return; }
          img.dataset.fallbackApplied = '1';
          img.src = fallback;
          markLoaded();
        }, { once: true });
      }
    });
  }

  renderSkeletonCard() {
    return `<div class="skeleton-card" aria-hidden="true"><div class="media-box"></div><div class="skel-line skel-title"></div><div class="skel-line skel-text"></div><div class="skel-line skel-text short"></div><div class="skel-line skel-btn"></div></div>`;
  }

  renderCard(item) {
    const title = this.escapeHtml(item.title);
    const description = this.escapeHtml(item.description);
    const category = this.escapeHtml(item.category || 'Услуга');
    const image = this.escapeHtml(item.image || '');
    const badgeHtml = item.badge ? `<span class="badge">${this.escapeHtml(item.badge)}</span>` : '';
    const stockHtml = item.inStock === false ? '<span class="stock-pill out-stock">Под заказ</span>' : '<span class="stock-pill in-stock">В наличии</span>';
    const specsMini = Array.isArray(item.specs) && item.specs.length ? `<div class="specs-mini">${item.specs.slice(0, 3).map((s) => `<span>${this.escapeHtml(s)}</span>`).join('')}</div>` : '';
    const oldPriceHtml = item.oldPrice ? `<span class="old-price">${item.oldPrice}${this.escapeHtml(this.config.currency)}</span>` : '';
    return `<article class="card" data-id="${this.escapeHtml(item.id)}"><div class="media-box">${badgeHtml}<img src="${image}" alt="${title}" loading="lazy"></div><div class="meta-row"><span class="cat-tag">${category}</span>${stockHtml}</div><div class="title-wrap"><h3 title="${title}">${title}</h3></div><div class="desc-block"><p class="desc-text">${description}</p><span class="more-btn">Показать больше</span></div>${specsMini}<div class="price-row"><span class="price">${item.price}${this.escapeHtml(this.config.currency)}</span>${oldPriceHtml}</div><button type="button" class="order-btn" data-action="order" data-id="${this.escapeHtml(item.id)}">Заказать</button></article>`;
  }

  renderCategoriesBar() {
    const counts = new Map();
    for (const item of this.state.items) { const cat = item.category || 'Услуга'; counts.set(cat, (counts.get(cat) || 0) + 1); }
    return ['all', ...counts.keys()].map((cat) => {
      const active = this.state.category === cat ? 'is-active' : '';
      const label = cat === 'all' ? 'Все' : cat;
      const count = cat === 'all' ? this.state.items.length : counts.get(cat);
      return `<button type="button" class="cat-chip ${active}" data-action="category" data-cat="${this.escapeHtml(cat)}">${this.escapeHtml(label)}<span class="cat-count">${count}</span></button>`;
    }).join('');
  }

  renderCatalogSection() {
    const catsEl = this.shadowRoot.querySelector('[data-role="cats"]');
    const contentEl = this.shadowRoot.querySelector('[data-role="content"]');
    const moreEl = this.shadowRoot.querySelector('[data-role="more"]');
    if (!contentEl) return;
    if (catsEl) catsEl.innerHTML = this.renderCategoriesBar();

    if (this.state.loading) { contentEl.innerHTML = `<div class="catalog-grid">${this.renderSkeletonCard().repeat(this.config.perPage)}</div>`; if (moreEl) moreEl.innerHTML = ''; return; }
    if (this.state.error) { contentEl.innerHTML = `<div class="error"><p>${this.escapeHtml(this.state.error)}</p><button type="button" class="order-btn" data-action="retry">Повторить загрузку</button></div>`; if (moreEl) moreEl.innerHTML = ''; return; }
    if (!this.state.items.length) { contentEl.innerHTML = `<div class="empty"><p>Каталог пуст</p><button type="button" class="order-btn" data-action="retry">Обновить</button></div>`; if (moreEl) moreEl.innerHTML = ''; return; }

    const filtered = this.getFilteredItems();
    if (!filtered.length) { contentEl.innerHTML = `<div class="empty"><p>По вашему запросу ничего не найдено. Попробуйте изменить запрос или сбросить фильтры.</p><button type="button" class="order-btn" data-action="reset-filters">Сбросить все фильтры</button></div>`; if (moreEl) moreEl.innerHTML = ''; return; }

    const visible = filtered.slice(0, this.state.visibleCount);
    contentEl.innerHTML = `<div class="catalog-grid">${visible.map((i) => this.renderCard(i)).join('')}</div>`;
    const left = filtered.length - visible.length;
    if (moreEl) moreEl.innerHTML = left > 0 ? `<button type="button" class="show-more-btn" data-action="show-more">Показать ещё (осталось ${left})</button>` : '';
  }

  renderModal() {
    const modalEl = this.shadowRoot.querySelector('.modal-backdrop');
    if (!modalEl) return;
    const item = this.state.selectedItem;
    if (!item) { modalEl.classList.remove('is-open'); modalEl.innerHTML = ''; return; }

    const title = this.escapeHtml(item.title);
    const description = this.escapeHtml(item.description);
    const image = this.escapeHtml(item.image || this.getFallbackImageDataUri());
    const curr = this.escapeHtml(this.config.currency);
    const lf = this.state.leadForm;

    let bodyHtml = '';
    if (this.state.modalMode === 'lead' && lf.sent) {
      bodyHtml = `<div class="success-box"><h3>Заявка отправлена</h3><p class="modal-desc">Услуга «${title}», сумма ${this.getLeadTotal()}${curr}. Менеджер свяжется с вами по контакту ${this.escapeHtml(lf.contact)}.</p><button type="button" class="order-btn" data-action="close-modal">Закрыть окно</button></div>`;
    } else if (this.state.modalMode === 'lead') {
      bodyHtml = `
        <form class="lead-form" data-role="lead-form" novalidate>
          <div class="lead-row">
            <label class="field-label">Пакет / опция
              <select class="field-select" data-field="plan">
                <option value="standard" ${lf.plan === 'standard' ? 'selected' : ''}>Базовый (×1.0)</option>
                <option value="pro" ${lf.plan === 'pro' ? 'selected' : ''}>Усиленный с A/B тестами (×1.35)</option>
                <option value="enterprise" ${lf.plan === 'enterprise' ? 'selected' : ''}>Под ключ + приоритет (×1.8)</option>
              </select>
            </label>
            <label class="field-label">Количество
              <div class="qty-box">
                <button type="button" class="qty-btn" data-action="qty" data-delta="-1" aria-label="Уменьшить">−</button>
                <span class="qty-val" data-role="qty-val">${lf.qty}</span>
                <button type="button" class="qty-btn" data-action="qty" data-delta="1" aria-label="Увеличить">+</button>
              </div>
            </label>
          </div>
          <label class="field-label">Ваше имя<input class="field-input" type="text" data-field="name" placeholder="Алексей" value="${this.escapeHtml(lf.name)}" required></label>
          <label class="field-label">Телефон или @username в Telegram<input class="field-input" type="text" data-field="contact" placeholder="+7 999 000-00-00 или @nickname" value="${this.escapeHtml(lf.contact)}" required></label>
          <div class="lead-total-box"><span>Итого к расчёту:</span><span data-role="lead-total">${this.getLeadTotal()}${curr}</span></div>
          <div class="lead-error" data-role="lead-error">${this.escapeHtml(lf.error)}</div>
          <div class="lead-actions">
            <button type="button" class="ghost-btn" data-action="back-to-detail">Назад к описанию</button>
            <button type="submit" class="order-btn" style="flex:1" ${lf.submitting ? 'disabled' : ''}>${lf.submitting ? 'Отправляем...' : 'Отправить заявку'}</button>
          </div>
        </form>`;
    } else {
      const specs = Array.isArray(item.specs) ? `<ul class="specs-list">${item.specs.map((s) => `<li>${this.escapeHtml(s)}</li>`).join('')}</ul>` : '';
      const oldPriceHtml = item.oldPrice ? `<span class="old-price">${item.oldPrice}${curr}</span>` : '';
      bodyHtml = `<img class="modal-img" src="${image}" alt="${title}"><p class="modal-desc">${description}</p>${specs}<div class="price-row"><span class="price">${item.price}${curr}</span>${oldPriceHtml}</div><button type="button" class="order-btn" data-action="order" data-id="${this.escapeHtml(item.id)}">Перейти к расчёту и заявке</button>`;
    }

    modalEl.classList.add('is-open');
    modalEl.innerHTML = `<div class="modal-shell" role="dialog" aria-modal="true" aria-label="${title}"><div class="modal-header"><h2 class="modal-title">${title}</h2><button type="button" class="modal-close" data-action="close-modal" aria-label="Закрыть"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></div><div class="modal-body">${bodyHtml}</div></div>`;
  }

  render() {
    // Каркас тулбара строится один раз, чтобы ввод в поиск не сбрасывал фокус.
    this.shadowRoot.innerHTML = `
      <style>${this.styles}</style>
      <div class="widget-container">
        <div class="toolbar">
          <div class="toolbar-top">
            <div class="search-box">
              <input class="search-input" type="search" data-role="search" placeholder="Поиск по услугам, тегам и задачам..." value="${this.escapeHtml(this.state.search)}">
              <button type="button" class="clear-btn" data-action="clear-search" aria-label="Очистить поиск">&times;</button>
            </div>
            <label class="stock-toggle"><input type="checkbox" data-role="stock" ${this.state.onlyInStock ? 'checked' : ''}>Только в наличии</label>
            <select class="sort-select" data-role="sort" aria-label="Сортировка">
              <option value="default" ${this.state.sort === 'default' ? 'selected' : ''}>По умолчанию</option>
              <option value="price_asc" ${this.state.sort === 'price_asc' ? 'selected' : ''}>Дешевле → дороже</option>
              <option value="price_desc" ${this.state.sort === 'price_desc' ? 'selected' : ''}>Дороже → дешевле</option>
            </select>
          </div>
          <div class="cats-bar" data-role="cats"></div>
        </div>
        <div data-role="content"></div>
        <div class="more-wrap" data-role="more"></div>
      </div>
      <div class="modal-backdrop"></div>
    `;
    this.state.shellBuilt = true;
    this.renderCatalogSection();
    if (this.state.selectedItem) this.renderModal();
  }
}

customElements.define('catalog-widget', CatalogWidget);