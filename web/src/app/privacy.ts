import { Component, ElementRef, HostListener, afterNextRender, inject } from '@angular/core';
import { Location } from '@angular/common';
import { RouterLink } from '@angular/router';
import { PageHeader } from './page-header';
import { I18nService } from './i18n/i18n.service';
import { TPipe } from './i18n/t.pipe';

/**
 * Static privacy-policy page ("Datenschutzerklärung"). Content supplied by
 * Bergportal GmbH (generated via Datenschutzpartner). Rendered as static
 * template markup.
 *
 * The policy body is kept in German: the document itself declares the German
 * version authoritative ("Bei der Veröffentlichung in einer anderen Sprache
 * bleibt die deutschsprachige Datenschutzerklärung massgeblich"), and machine-
 * translating standardized legal text carries real risk. In English mode we
 * show a short banner explaining this; the chrome (back link) is localized.
 *
 * In-page anchors (table of contents, href="#…"): with <base href="/"> the
 * browser resolves "#cookies" against the base, i.e. to "/#cookies" — the home
 * page. So after render we rewrite those hrefs to the current page path
 * (right-click "copy link" / new tab then work), and plain clicks are handled
 * here: scroll to the section without a router navigation.
 */
@Component({
  selector: 'app-privacy',
  imports: [RouterLink, PageHeader, TPipe],
  templateUrl: './privacy.html',
  styleUrl: './privacy.css',
})
export class Privacy {
  protected readonly i18n = inject(I18nService);
  private readonly host: ElementRef<HTMLElement> = inject(ElementRef);
  private readonly location = inject(Location);

  constructor() {
    // Browser only (afterNextRender doesn't run during SSR).
    afterNextRender(() => {
      const page = this.pagePath();
      for (const a of this.anchorLinks()) {
        a.setAttribute('href', `${page}#${a.dataset['fragment']}`);
      }
    });
  }

  @HostListener('click', ['$event'])
  onClick(ev: MouseEvent): void {
    // Let the browser handle new-tab / new-window / non-primary clicks; the
    // rewritten href already points at the right page.
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) {
      return;
    }
    const link = (ev.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a[data-fragment]');
    if (!link || !this.host.nativeElement.contains(link)) return;

    const id = link.dataset['fragment'] ?? '';
    const target = id ? this.host.nativeElement.querySelector<HTMLElement>(`#${CSS.escape(id)}`) : null;
    if (!target) return;

    ev.preventDefault();
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    // Move keyboard/screen-reader focus to the section as well.
    if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
    // Reflect the section in the URL (shareable, back button works) without
    // triggering a router navigation.
    this.location.go(`${this.pagePath()}#${id}`);
  }

  /**
   * All in-page links ("#…"). Tagged with data-fragment once, so the original
   * fragment survives the href rewrite.
   */
  private anchorLinks(): HTMLAnchorElement[] {
    const links = this.host.nativeElement.querySelectorAll<HTMLAnchorElement>('a[href^="#"], a[data-fragment]');
    return Array.from(links, (a) => {
      if (!a.dataset['fragment']) a.dataset['fragment'] = a.getAttribute('href')!.slice(1);
      return a;
    });
  }

  /** Current path without query/fragment, e.g. "/de/datenschutz". */
  private pagePath(): string {
    return this.location.path(false).split(/[?#]/)[0] || '/';
  }
}
