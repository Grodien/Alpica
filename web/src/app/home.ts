import {
  AfterViewInit,
  Component,
  ElementRef,
  OnDestroy,
  PLATFORM_ID,
  ViewChild,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ReportsService, type BoundingBox, type Report } from './reports.service';
import { ResultsList } from './results-list';
import { FilterSheet } from './filter-sheet';
import { FilterDropdown } from './filter-dropdown';
import { FILTER_CATEGORIES, FILTER_SOURCES } from './filter-options';
import { activityDisplay } from './activity-icons';
import { I18nService } from './i18n/i18n.service';
import { TPipe } from './i18n/t.pipe';
import { LangSwitcher } from './i18n/lang-switcher';

/** Viewport width (px) at/above which the desktop layout is used. */
const DESKTOP_BREAKPOINT = 860;

/** Date-range slider steps (labels from the Figma mobile design). */
interface RangeStep {
  /** Translation key for the slider label. */
  labelKey: string;
  /** Days back from "now" for from/to. null means "no lower bound" (Alle). */
  days: number | null;
}
const RANGE_STEPS: RangeStep[] = [
  { labelKey: 'range.3days', days: 3 },
  { labelKey: 'range.1week', days: 7 },
  { labelKey: 'range.1month', days: 30 },
  { labelKey: 'range.6months', days: 180 },
  { labelKey: 'range.all', days: null },
];

/** For "Alle": a lower bound far enough back to include everything. */
const RANGE_ALL_DAYS = 3650; // ~10 years

/** Default map view (European Alps) used before the first search. */
const DEFAULT_CENTER: [number, number] = [46.8, 9.2];
const DEFAULT_ZOOM = 9;

/**
 * Skitourenguru tile server (standard XYZ scheme via query params). It serves
 * the region-appropriate topo map across the whole Alps. NOTE: the server uses
 * a Referer allowlist — it works from localhost, but for a public domain you
 * likely need Skitourenguru to whitelist it. See the map notes in the README.
 */
const SKITOURENGURU_TILES = 'https://map.skitourenguru.com/AP_SG_TOPO_MINI.tms?x={x}&y={y}&z={z}';

/**
 * Fallback base map for areas outside the Skitourenguru coverage. Documented
 * path from opentopomap.org/about; Leaflet fills {s} with a/b/c (its default
 * `subdomains`). consentmanager must allow `*.opentopomap.org`.
 */
const FALLBACK_TILES = 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png';

/**
 * Workaround: exclude the OpenTopoMap fallback tiles from consentmanager's
 * auto-blocking (data-cmp-ab="1"). true = tiles load WITHOUT user consent
 * (user IP goes to OpenTopoMap; needs legal sign-off). false = the CMP decides
 * (tiles stay blocked until the CMP knows/releases the OpenTopoMap vendor).
 */
const OTM_BYPASS_CMP_AUTOBLOCK = false;

/**
 * Selected-pin animation. true = radar waves expanding from the pin tip,
 * false = the classic box-shadow pulse ring.
 */
const SELECTED_PIN_RADAR = true;

@Component({
  selector: 'app-home',
  imports: [ResultsList, FilterSheet, FilterDropdown, RouterLink, TPipe, LangSwitcher],
  templateUrl: './home.html',
  styleUrl: './home.css',
})
export class Home implements AfterViewInit, OnDestroy {
  private readonly reports = inject(ReportsService);
  private readonly platformId = inject(PLATFORM_ID);
  protected readonly i18n = inject(I18nService);

  @ViewChild('mapEl') private mapEl!: ElementRef<HTMLDivElement>;
  @ViewChild('resultsPanel') private resultsPanel?: ElementRef<HTMLElement>;
  // Mobile-only sticky chrome, used to offset the scroll-to-map so the map is
  // not hidden behind the pinned header + search block.
  @ViewChild('mobileHeader') private mobileHeader?: ElementRef<HTMLElement>;
  @ViewChild('mobileSearch') private mobileSearch?: ElementRef<HTMLElement>;

  protected readonly steps = RANGE_STEPS;

  /** Desktop dropdown options (reuse the mobile filter definitions). Computed so
      the category labels re-translate when the language changes. */
  protected readonly categoryOptions = computed(() =>
    FILTER_CATEGORIES.map((c) => ({
      key: c.key,
      label: this.i18n.t(c.labelKey),
      icon: c.icon,
      color: c.color,
    })),
  );
  protected readonly sourceOptions = FILTER_SOURCES.map((sr) => ({
    key: sr.key,
    label: sr.label,
  }));
  protected readonly rangeIndex = signal(2); // default "1 Monat" (30 days)
  protected readonly results = signal<Report[]>([]);
  protected readonly loading = signal(false);
  protected readonly selectedId = signal<number | null>(null);

  /**
   * Free-text search query bound to the mobile search bar. Presentational for
   * now: it keeps the input controlled but is intentionally NOT wired into the
   * bbox search, which stays viewport-driven (see refresh()).
   */
  protected readonly query = signal('');

  /** The currently APPLIED search term (empty = viewport/bbox mode). While a
      term is active, pan/zoom does NOT trigger a new search. */
  protected readonly searchTerm = signal('');

  /** Filter bottom-sheet state (mobile). */
  protected readonly filterOpen = signal(false);
  /** Selected activity category keys (see filter-options.ts). */
  protected readonly selectedActivities = signal<string[]>([]);
  /** Selected source keys. */
  protected readonly selectedSources = signal<string[]>([]);

  /** Max results requested from the API; a full page means there may be more. */
  protected readonly resultLimit = 200;

  /** Translation key for the results counter (singular / plural / capped "200+"). */
  protected readonly resultsCountKey = computed(() => {
    const n = this.results().length;
    if (n >= this.resultLimit) return 'home.resultsCountMax';
    return n === 1 ? 'home.resultsCountOne' : 'home.resultsCount';
  });

  /** Total number of active filters (activities + sources) for the button badge. */
  protected readonly activeFilterCount = computed(
    () => this.selectedActivities().length + this.selectedSources().length,
  );

  /** True on desktop-width viewports. SSR renders the mobile layout by default. */
  protected readonly isDesktop = signal(false);

  /**
   * List order for display: the selected report (if any) is moved to the top,
   * the rest keep their original order. The map markers still use the raw
   * `results`, so this only affects the list.
   */
  protected readonly orderedResults = computed<Report[]>(() => {
    const all = this.results();
    // Desktop: never reorder — the selected item is shown in place (and the
    // list scrolls to it on a pin click). Mobile: move the selected item to the
    // top so it's immediately visible above the fold.
    if (this.isDesktop()) return all;
    const id = this.selectedId();
    if (id == null) return all;
    const selected = all.find((r) => r.id === id);
    if (!selected) return all;
    return [selected, ...all.filter((r) => r.id !== id)];
  });

  /** Pin labels/tooltips are translated text, so redraw them when the language
      changes (the map view itself is untouched). */
  private readonly redrawOnLangChange = effect(() => {
    this.i18n.lang();
    untracked(() => {
      if (this.L && this.layer) this.drawMarkers(this.results());
    });
  });

  private onResize = (): void => {
    const wasDesktop = this.isDesktop();
    this.isDesktop.set(window.innerWidth >= DESKTOP_BREAKPOINT);
    // Tooltips are desktop-only, so redraw the pins when the layout flips.
    if (wasDesktop !== this.isDesktop() && this.L && this.layer) {
      this.drawMarkers(this.results());
    }
    // The map container size changes between layouts; keep Leaflet in sync.
    setTimeout(() => this.map?.invalidateSize(), 0);
  };

  // Leaflet is browser-only; these are set after dynamic import.
  private L: typeof import('leaflet') | null = null;
  private map: import('leaflet').Map | null = null;
  private markers = new Map<number, import('leaflet').Marker>();
  private layer: import('leaflet').LayerGroup | null = null;
  private userMarker: import('leaflet').Marker | null = null;
  /** Opens the map credits panel and auto-collapses it (set by addCreditsControl). */
  private showCreditsBriefly: (() => void) | null = null;
  /** True while a geolocation request is in flight (for button state). */
  protected readonly locating = signal(false);
  private moveDebounce: ReturnType<typeof setTimeout> | null = null;

  get currentStep(): RangeStep {
    return this.steps[this.rangeIndex()];
  }

  /** Translated label for a range step (used by the slider templates). */
  protected stepLabel(step: RangeStep): string {
    return this.i18n.t(step.labelKey);
  }

  async ngAfterViewInit(): Promise<void> {
    if (!isPlatformBrowser(this.platformId)) return;

    // Pick the layout for the current viewport and track resizes.
    this.onResize();
    window.addEventListener('resize', this.onResize);

    try {
      // Load Leaflet only in the browser (it touches window/document). Leaflet
      // is a CommonJS module, so depending on interop the API may live on
      // `.default`. Resolve whichever object actually exposes `map()`.
      const mod: any = await import('leaflet');
      const leaflet: typeof import('leaflet') =
        typeof mod.map === 'function' ? mod : mod.default;
      this.L = leaflet;

      this.map = leaflet.map(this.mapEl.nativeElement, {
        center: DEFAULT_CENTER,
        zoom: DEFAULT_ZOOM,
        // Furthest zoom-out: at the Alps latitude, zoom 3 makes the metric
        // scale bar read 1000 km. Don't allow zooming out past that.
        minZoom: 3,
        // Zoom buttons are hidden on mobile (pinch-to-zoom is used there).
        zoomControl: this.isDesktop(),
        // Hide the "Leaflet" attribution badge in the corner.
        attributionControl: false,
      });

      // --- Base map --------------------------------------------------------
      // Skitourenguru's own tile server. It internally picks the best regional
      // map (swisstopo for Switzerland, IGN for France, etc.), so no manual
      // layer switch is needed — one layer covers the whole Alps.
      // Uses an XYZ scheme with query params: ?x=&y=&z=.
      // Map credits live behind a small "i" button (bottom-left). It lists
      // the attribution of whichever tile layers are currently on the map.
      this.addCreditsControl(leaflet);

      const primary = leaflet.tileLayer(SKITOURENGURU_TILES, {
        maxZoom: 17,
        attribution:
          '&copy; <a href="https://skitourenguru.com" target="_blank" rel="noopener">Skitourenguru</a> / swisstopo, IGN',
      });
      primary.addTo(this.map);

      // Fallback for regions Skitourenguru doesn't cover (it answers 404
      // there, e.g. Australia): on the first tile error, add OpenTopoMap
      // beneath. Tiles the primary layer can't deliver stay transparent, so
      // the fallback shows through only where needed. Lazy, so users who stay
      // in the Alps never request OpenTopoMap tiles.
      let fallback: import('leaflet').TileLayer | null = null;
      primary.on('tileerror', () => {
        if (fallback || !this.map) return;
        fallback = leaflet.tileLayer(FALLBACK_TILES, { maxZoom: 17, zIndex: 0 });
        if (OTM_BYPASS_CMP_AUTOBLOCK) {
          // Exclude the tiles from consentmanager's auto-blocking. The
          // attribute must be set before the tile is inserted into the DOM,
          // hence the custom createTile (mirrors Leaflet's default one).
          const fb = fallback as any;
          fb.createTile = (coords: import('leaflet').Coords, done: import('leaflet').DoneCallback) => {
            const tile = document.createElement('img');
            leaflet.DomEvent.on(tile, 'load', () => fb._tileOnLoad(done, tile));
            leaflet.DomEvent.on(tile, 'error', (e) => fb._tileOnError(done, tile, e));
            tile.alt = '';
            tile.setAttribute('role', 'presentation');
            tile.setAttribute('data-cmp-ab', '1');
            tile.src = fallback!.getTileUrl(coords);
            return tile;
          };
        }
        // Licence text as requested by OpenTopoMap (opentopomap.org/about).
        // Built on demand so it follows the current UI language.
        fallback.getAttribution = () =>
          `${this.i18n.t('map.mapData')}: &copy; ` +
          `<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>` +
          `${this.i18n.t('map.contributors')}, SRTM | ${this.i18n.t('map.mapStyle')}: &copy; ` +
          `<a href="https://opentopomap.org" target="_blank" rel="noopener">OpenTopoMap</a> ` +
          `(<a href="https://creativecommons.org/licenses/by-sa/3.0/" target="_blank" rel="noopener">CC-BY-SA</a>)`;
        fallback.addTo(this.map);
        // Make sure the primary layer stays on top of the fallback.
        primary.setZIndex(1);
        // OSM attribution guidelines: the credit must be shown initially; it
        // may collapse after 5 s or on map interaction and stay reachable via
        // the "i" button. So pop the panel open once the fallback appears.
        this.showCreditsBriefly?.();
      });

      this.layer = leaflet.layerGroup().addTo(this.map);

      // Scale bar (bottom-left), metric only — matches the Figma map design.
      leaflet.control.scale({ position: 'bottomleft', imperial: false }).addTo(this.map);

      // Re-query whenever the viewport settles.
      this.map.on('moveend', () => this.onViewportChanged());

      // The container may have had zero size during init (e.g. before layout
      // settled). Recalculate once the current frame is done, then load data.
      setTimeout(() => {
        this.map?.invalidateSize();
        this.onViewportChanged();
      }, 0);
    } catch (err) {
      console.error('[map] failed to initialise Leaflet:', err);
    }
  }

  ngOnDestroy(): void {
    if (this.moveDebounce) clearTimeout(this.moveDebounce);
    if (this.searchDebounce) clearTimeout(this.searchDebounce);
    if (isPlatformBrowser(this.platformId)) {
      window.removeEventListener('resize', this.onResize);
    }
    this.map?.remove();
  }

  /** Minimum characters before a typed query triggers an automatic search. */
  private static readonly MIN_SEARCH_CHARS = 3;
  /** Debounce for the as-you-type search so we don't fire on every keystroke. */
  private searchDebounce: ReturnType<typeof setTimeout> | null = null;

  /**
   * Search bar input handler — keeps the `query` signal controlled and triggers
   * the search automatically once at least MIN_SEARCH_CHARS are entered
   * (debounced). Clearing the field returns to the viewport (bbox) search.
   */
  onQueryInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.query.set(value);
    if (!isPlatformBrowser(this.platformId)) return;

    if (this.searchDebounce) clearTimeout(this.searchDebounce);
    const term = value.trim();

    if (term.length === 0) {
      // Field cleared -> drop the active term and go back to viewport search.
      if (this.searchTerm().length > 0) {
        this.searchTerm.set('');
        this.refresh();
      }
      return;
    }

    // Wait until there are enough characters to make a meaningful search.
    if (term.length < Home.MIN_SEARCH_CHARS) return;

    this.searchDebounce = setTimeout(() => this.onSearchSubmit(), 300);
  }

  /**
   * Submit the free-text search (as-you-type once >= 3 chars, or Enter / the
   * search button). Runs an API text search across ALL reports, then fits the
   * map to the results. While a term is active, map pan/zoom no longer triggers
   * a bbox search (see refresh()).
   */
  onSearchSubmit(): void {
    const term = this.query().trim();
    this.searchTerm.set(term);
    if (term.length === 0) {
      // Empty submit behaves like clearing: go back to viewport search.
      this.refresh();
      return;
    }
    this.loading.set(true);
    this.reports
      .searchByText(term, this.range(), {
        categories: this.selectedActivities(),
        sources: this.selectedSources(),
      })
      .subscribe({
        next: (res) => {
          this.setResults(res.results);
          this.loading.set(false);
          this.fitMapToResults(res.results);
        },
        error: () => this.loading.set(false),
      });
  }

  /** Clear the search term and return to viewport (bbox) search. */
  clearSearch(): void {
    if (this.searchDebounce) clearTimeout(this.searchDebounce);
    this.query.set('');
    this.searchTerm.set('');
    this.refresh();
  }

  /** Fits the map view to show all geolocated results (if any). */
  private fitMapToResults(results: Report[]): void {
    if (!this.L || !this.map) return;
    const pts = results
      .filter((r) => r.latitude != null && r.longitude != null)
      .map((r) => [r.latitude as number, r.longitude as number] as [number, number]);
    if (pts.length === 0) return;
    const bounds = this.L.latLngBounds(pts);
    // suppressNextSearch: fitBounds triggers moveend, but we must NOT run a bbox
    // search for it (we're in search mode). refresh() already guards on
    // searchTerm, so no extra flag is needed.
    this.map.fitBounds(bounds, { padding: [40, 40], maxZoom: 14 });
  }

  /**
   * Filter button hook — opens the filter bottom-sheet.
   */
  onFilter(): void {
    this.filterOpen.set(true);
  }

  /** Toggle an activity category in the selection (live). */
  toggleActivity(key: string): void {
    this.selectedActivities.update((cur) =>
      cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key],
    );
    this.applyCurrent();
  }

  /** Toggle a source in the selection (live). */
  toggleSource(key: string): void {
    this.selectedSources.update((cur) =>
      cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key],
    );
    this.applyCurrent();
  }

  /** Clear all filters. */
  resetFilters(): void {
    this.selectedActivities.set([]);
    this.selectedSources.set([]);
    this.applyCurrent();
  }

  /** Clear just the category selection (desktop dropdown "x"). */
  clearActivities(): void {
    this.selectedActivities.set([]);
    this.applyCurrent();
  }

  /** Clear just the source selection (desktop dropdown "x"). */
  clearSources(): void {
    this.selectedSources.set([]);
    this.applyCurrent();
  }

  /** Close the filter sheet; the current filter is already applied live. */
  closeFilter(): void {
    this.filterOpen.set(false);
  }


  /** Slider change handler (native range input, desktop). */
  onRangeInput(event: Event): void {
    const idx = Number((event.target as HTMLInputElement).value);
    this.rangeIndex.set(idx);
    this.applyCurrent();
  }

  /** Custom date-range slider: select a step by index (mobile). */
  selectRange(i: number): void {
    if (i < 0 || i >= this.steps.length) return;
    this.rangeIndex.set(i);
    this.applyCurrent();
  }

  /** Debounced bbox search triggered on map move/zoom. Suppressed while a
      free-text search term is active (pan/zoom must not override the search). */
  private onViewportChanged(): void {
    if (this.searchTerm().length > 0) return;
    if (this.moveDebounce) clearTimeout(this.moveDebounce);
    this.moveDebounce = setTimeout(() => this.refresh(), 300);
  }

  /**
   * Re-run whichever search mode is currently active: free-text search when a
   * term is set, otherwise a viewport (bbox) search. Used by filter/range
   * changes so they apply in both modes.
   */
  private applyCurrent(): void {
    if (this.searchTerm().length > 0) {
      this.onSearchSubmit();
    } else {
      this.refresh();
    }
  }

  /** Runs a bbox search for the current viewport + date range. */
  private refresh(): void {
    if (!this.map) return;
    const b = this.map.getBounds();
    const bbox: BoundingBox = {
      minLat: b.getSouth(),
      maxLat: b.getNorth(),
      minLng: b.getWest(),
      maxLng: b.getEast(),
    };
    this.loading.set(true);
    this.reports
      .searchByBoundingBox(bbox, this.range(), {
        categories: this.selectedActivities(),
        sources: this.selectedSources(),
      })
      .subscribe({
      next: (res) => {
        this.setResults(res.results);
        this.loading.set(false);
      },
      error: () => this.loading.set(false),
    });
  }

  /**
   * Current date range: from = start (00:00) of the day `step.days` ago,
   * to = now. Reports are day-granular (stored at 00:00:00), so the lower
   * bound must be normalized to the START of the boundary day — otherwise a
   * report dated N days ago at midnight would be excluded by the current
   * time-of-day (e.g. "3 Tage" at 14:00 would drop that day's reports).
   */
  private range(): { from: string; to: string; limit: number } {
    const to = new Date();
    const days = this.currentStep.days ?? RANGE_ALL_DAYS; // Alle -> very wide window
    const from = new Date();
    from.setUTCDate(from.getUTCDate() - days);
    from.setUTCHours(0, 0, 0, 0); // start of that day (reports are day-granular)
    return { from: from.toISOString(), to: to.toISOString(), limit: this.resultLimit };
  }

  /** Updates results + redraws map markers. */
  private setResults(results: Report[]): void {
    this.results.set(results);
    // Keep the current selection if that report is still in the new results
    // (e.g. after a pan/zoom refresh); otherwise clear it.
    const current = this.selectedId();
    if (current != null && !results.some((r) => r.id === current)) {
      this.selectedId.set(null);
    }
    this.drawMarkers(results);
  }

  /**
   * Shrink-wraps a tooltip that wrapped onto several lines. With only CSS, a
   * wrapped text keeps the full max-width box (empty space on the right), so we
   * measure the widest line and set the box to exactly that width, then let
   * Leaflet re-center it above the pin.
   */
  private fitTooltip(tooltip: import('leaflet').Tooltip, text: HTMLElement): void {
    const el = tooltip.getElement();
    if (!el) return;
    el.style.width = ''; // back to CSS max-content before measuring
    const range = document.createRange();
    range.selectNodeContents(text);
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0);
    if (rects.length < 2) return; // single line already fits snugly
    const textWidth =
      Math.max(...rects.map((r) => r.right)) - Math.min(...rects.map((r) => r.left));
    const cs = getComputedStyle(el);
    const extra =
      cs.boxSizing === 'border-box'
        ? parseFloat(cs.paddingLeft) +
          parseFloat(cs.paddingRight) +
          parseFloat(cs.borderLeftWidth) +
          parseFloat(cs.borderRightWidth)
        : 0;
    el.style.width = `${Math.ceil(textWidth + extra) + 1}px`;
    tooltip.update();
  }

  /** "YYYY-MM-DD…" or ISO -> "DD.MM.YYYY" (same format as the result cards). */
  private formatReportDate(date: string | null): string {
    if (!date) return '';
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(date.trim());
    if (m) return `${m[3]}.${m[2]}.${m[1]}`;
    const parsed = new Date(date);
    if (Number.isNaN(parsed.getTime())) return '';
    const d = String(parsed.getDate()).padStart(2, '0');
    const mo = String(parsed.getMonth() + 1).padStart(2, '0');
    return `${d}.${mo}.${parsed.getFullYear()}`;
  }

  private drawMarkers(results: Report[]): void {
    if (!this.L || !this.layer) return;
    this.layer.clearLayers();
    this.markers.clear();

    for (const r of results) {
      if (r.latitude == null || r.longitude == null) continue;
      const { iconUrl, labelKey, color } = activityDisplay(r.activity);
      const label = this.i18n.t(labelKey);
      const desktop = this.isDesktop();
      const marker = this.L.marker([r.latitude, r.longitude], {
        icon: this.L.divIcon({
          className: 'pin',
          // Teardrop pin in the category color with the white category icon.
          // The icon SVG is single-color, recolored to white via a CSS filter.
          // Desktop uses the richer hover tooltip below instead of a native title.
          html:
            `<span class="pin__drop" style="background:${color}"${desktop ? '' : ` title="${label}"`}>` +
            `<img class="pin__img" src="${iconUrl}" alt="" />` +
            `</span>`,
          iconSize: [34, 42],
          iconAnchor: [17, 42],
          // Tooltip sits just above the top of the pin.
          tooltipAnchor: [0, -40],
        }),
      });
      if (desktop) {
        // "Route type – Title, Date" on mouseover. Built as a DOM node with
        // textContent so report titles (external data) are never parsed as HTML.
        const text = document.createElement('span');
        const date = this.formatReportDate(r.date);
        text.textContent =
          `${label} – ${r.title || this.i18n.t('result.noTitle')}` + (date ? `, ${date}` : '');
        marker.bindTooltip(text, {
          direction: 'top',
          className: 'pin-tooltip',
          opacity: 1,
        });
        marker.on('tooltipopen', (e) => this.fitTooltip(e.tooltip, text));
      }
      marker.on('click', () => this.selectReport(r.id));
      marker.addTo(this.layer);
      this.markers.set(r.id, marker);
    }

    // Markers were recreated — re-apply the highlight if the selected report is
    // still on the map.
    this.applySelectionHighlight(this.selectedId());
  }

  /**
   * Centers the map on the user's current position and drops a location marker.
   * Uses the browser Geolocation API; no-op outside the browser.
   */
  locate(): void {
    if (!isPlatformBrowser(this.platformId) || !navigator.geolocation) return;
    this.locating.set(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        this.locating.set(false);
        const { latitude, longitude } = pos.coords;
        if (!this.L || !this.map) return;
        const latlng: [number, number] = [latitude, longitude];
        // Drop/replace a simple location dot marker.
        if (this.userMarker) {
          this.userMarker.setLatLng(latlng);
        } else {
          this.userMarker = this.L.marker(latlng, {
            icon: this.L.divIcon({
              className: 'user-loc',
              html: '<span class="user-loc__dot"></span>',
              iconSize: [20, 20],
              iconAnchor: [10, 10],
            }),
            interactive: false,
            keyboard: false,
          }).addTo(this.map);
        }
        this.map.setView(latlng, Math.max(this.map.getZoom(), 12));
      },
      (err) => {
        this.locating.set(false);
        console.warn('[geolocation] failed:', err.message);
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
    );
  }

  /**
   * Selection from a MAP PIN click. Both layouts select the report and give its
   * marker the persistent highlight (only one at a time). Additionally:
   *   - Desktop: scroll the right-hand results panel to the selected card.
   *   - Mobile:  the selected card moves to the top of the list (orderedResults).
   */
  selectReport(id: number): void {
    this.selectedId.set(id);
    this.applySelectionHighlight(id);
    if (this.isDesktop()) {
      this.scrollListToReport(id);
    }
  }

  /**
   * Selection from a LIST item. Selects + highlights the pin. Layout-specific:
   *   - Mobile:  scroll the page up to the map so the highlighted pin is visible.
   *   - Desktop: nothing extra — the item is simply shown as selected in place.
   */
  selectFromList(id: number): void {
    this.selectedId.set(id);
    this.applySelectionHighlight(id);
    if (!isPlatformBrowser(this.platformId)) return;
    if (!this.isDesktop()) {
      // Mobile: bring the map (with the highlighted pin) into view. The header
      // and search block are sticky, so a plain scrollIntoView({block:'start'})
      // would leave the map top hidden behind them. Scroll the window so the
      // map top lands just below the combined sticky-chrome height instead.
      setTimeout(() => {
        const mapEl = this.mapEl?.nativeElement;
        if (!mapEl) return;
        const stickyOffset =
          (this.mobileHeader?.nativeElement?.offsetHeight ?? 0) +
          (this.mobileSearch?.nativeElement?.offsetHeight ?? 0);
        const top = mapEl.getBoundingClientRect().top + window.scrollY - stickyOffset;
        window.scrollTo({ top: Math.max(top, 0), behavior: 'smooth' });
      }, 0);
    }
  }

  /**
   * Desktop only: scroll the results panel so the selected card is visible.
   */
  private scrollListToReport(id: number): void {
    if (!isPlatformBrowser(this.platformId)) return;
    setTimeout(() => {
      const panel = this.resultsPanel?.nativeElement;
      const card = panel?.querySelector<HTMLElement>(`[data-report-id="${id}"]`);
      card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 0);
  }

  /**
   * Bottom-left "i" button (next to the scale bar) that toggles a small panel with the attribution
   * of all tile layers currently on the map (collected via `layeradd` /
   * `layerremove`, so the OpenTopoMap fallback credit appears only once used).
   * Closes on map click.
   */
  private addCreditsControl(leaflet: typeof import('leaflet')): void {
    const map = this.map;
    if (!map) return;
    const control = new leaflet.Control({ position: 'bottomleft' });
    control.onAdd = () => {
      const label = this.i18n.t('map.attribution');
      const box = leaflet.DomUtil.create('div', 'map-credits');
      const btn = leaflet.DomUtil.create('button', 'map-credits__btn', box) as HTMLButtonElement;
      btn.type = 'button';
      btn.textContent = 'i';
      btn.title = label;
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-expanded', 'false');
      const panel = leaflet.DomUtil.create('div', 'map-credits__panel', box);
      panel.hidden = true;

      const render = () => {
        // Attribution strings are static, trusted constants (see tile layers)
        // plus translation strings from our own dictionaries.
        const items: string[] = [];
        map.eachLayer((l) => {
          const a = (l as import('leaflet').TileLayer).getAttribution?.();
          if (a) items.push(a);
        });
        panel.innerHTML = items.map((a) => `<p>${a}</p>`).join('');
      };
      let autoClose: ReturnType<typeof setTimeout> | null = null;
      const clearAutoClose = () => {
        if (autoClose) clearTimeout(autoClose);
        autoClose = null;
        map.off('movestart zoomstart', closeOnInteraction);
      };
      const setOpen = (open: boolean) => {
        clearAutoClose();
        // Re-render on open so the text follows the current UI language.
        if (open) render();
        panel.hidden = !open;
        btn.setAttribute('aria-expanded', String(open));
      };
      const closeOnInteraction = () => setOpen(false);
      btn.addEventListener('click', () => setOpen(!!panel.hidden));
      map.on('click', () => setOpen(false));

      // Open the panel, then collapse it after 5 s or on the next pan/zoom
      // (OSM attribution guidelines, "Interactive maps").
      this.showCreditsBriefly = () => {
        if (!panel.hidden) return;
        setOpen(true);
        autoClose = setTimeout(() => setOpen(false), 5000);
        map.on('movestart zoomstart', closeOnInteraction);
      };
      // Only tile layers carry attribution; skip the (many) marker add/removes.
      map.on('layeradd layerremove', (e) => {
        if ((e.layer as import('leaflet').TileLayer).getAttribution?.()) render();
      });
      render();

      // Don't let clicks / double-clicks / scroll on the control reach the map.
      leaflet.DomEvent.disableClickPropagation(box);
      leaflet.DomEvent.disableScrollPropagation(box);
      return box;
    };
    control.addTo(map);
  }

  /** Moves the persistent `pin--selected` highlight to the given marker. */
  private applySelectionHighlight(id: number | null): void {
    // Clear the previous selection highlight.
    for (const marker of this.markers.values()) {
      marker.getElement()?.classList.remove('pin--selected', 'pin--radar');
    }
    if (id == null) return;
    const el = this.markers.get(id)?.getElement();
    if (el) {
      el.classList.add('pin--selected');
      if (SELECTED_PIN_RADAR) el.classList.add('pin--radar');
      // Bring the selected pin to the front.
      this.markers.get(id)?.setZIndexOffset(1000);
    }
  }

  /** List item hover -> dim transient highlight on the matching map pin. */
  highlightPin(id: number): void {
    this.markers.get(id)?.getElement()?.classList.add('pin--hover');
  }

  /** List item hover end -> remove the transient hover highlight. */
  unhighlightPin(id: number): void {
    this.markers.get(id)?.getElement()?.classList.remove('pin--hover');
  }

  trackById(_i: number, r: Report): number {
    return r.id;
  }
}
