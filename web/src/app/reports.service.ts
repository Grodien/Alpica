import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, REQUEST, inject } from '@angular/core';
import { Observable } from 'rxjs';

/** A normalized report as returned by the API. */
export interface Report {
  id: number;
  source: string;
  sourceId: string;
  title: string | null;
  date: string | null;
  latitude: number | null;
  longitude: number | null;
  place: string | null;
  description: string | null;
  author: string | null;
  thumbnail: string | null;
  activity: string | null;
  category: string | null;
  url: string | null;
  /** Original observation (e.g. regobs.no), in addition to `url`. */
  sourceUrl: string | null;
  /** Licence name (e.g. "NLOD 2.0") and link, when the source requires it. */
  license: string | null;
  licenseUrl: string | null;
  /** Ready-made credit text, e.g. "Observation by X via Regobs / Varsom". */
  attribution: string | null;
}

/**
 * True if the report has usable map coordinates. Missing values, non-finite
 * numbers, out-of-range values and the "null island" placeholder (0, 0) that
 * some sources emit for unknown locations are all treated as invalid, so such
 * reports stay in the list but get no map pin.
 */
export function hasValidCoords(r: Pick<Report, 'latitude' | 'longitude'>): boolean {
  if (r.latitude == null || r.longitude == null) return false;
  // The API serializes MySQL DECIMAL columns as strings ("46.123456").
  const lat = Number(r.latitude);
  const lng = Number(r.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return false;
  if (lat === 0 && lng === 0) return false;
  return true;
}

export interface SearchResponse {
  count: number;
  results: Report[];
}

export interface DateRange {
  from?: string;
  to?: string;
  limit?: number;
}

export interface BoundingBox {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

/** Optional activity/source filters sent to the server. */
export interface ReportFilters {
  /** Normalized category keys (OR-matched via category IN (...)). */
  categories?: string[];
  /** DB source keys (OR-matched). */
  sources?: string[];
}

/**
 * Talks to the SAME-ORIGIN proxy endpoints (`/api/search`, `/api/bbox`) served
 * by the Angular SSR server (see src/server.ts). Those endpoints inject the
 * `x-api-key` header server-side, so the real API URL and key never reach the
 * browser.
 *
 * During SSR, HttpClient needs an absolute URL, so we derive the current origin
 * from the incoming request. In the browser a relative URL is used.
 */
@Injectable({ providedIn: 'root' })
export class ReportsService {
  private readonly http = inject(HttpClient);
  private readonly request = inject(REQUEST, { optional: true });

  /** Bounding-box search for the current map viewport. */
  searchByBoundingBox(
    bbox: BoundingBox,
    range: DateRange = {},
    filters: ReportFilters = {},
  ): Observable<SearchResponse> {
    let params = new HttpParams()
      .set('minLat', String(bbox.minLat))
      .set('maxLat', String(bbox.maxLat))
      .set('minLng', String(bbox.minLng))
      .set('maxLng', String(bbox.maxLng));
    params = this.applyRange(params, range);
    if (filters.categories?.length) {
      params = params.set('categories', filters.categories.join(','));
    }
    if (filters.sources?.length) {
      params = params.set('sources', filters.sources.join(','));
    }
    return this.http.get<SearchResponse>(`${this.baseUrl()}/api/bbox`, { params });
  }

  /** Free-text search across all reports (not viewport-bound). */
  searchByText(
    q: string,
    range: DateRange = {},
    filters: ReportFilters = {},
  ): Observable<SearchResponse> {
    let params = new HttpParams().set('q', q);
    params = this.applyRange(params, range);
    if (filters.categories?.length) {
      params = params.set('categories', filters.categories.join(','));
    }
    if (filters.sources?.length) {
      params = params.set('sources', filters.sources.join(','));
    }
    return this.http.get<SearchResponse>(`${this.baseUrl()}/api/search`, { params });
  }

  private applyRange(params: HttpParams, range: DateRange): HttpParams {
    if (range.from) params = params.set('from', range.from);
    if (range.to) params = params.set('to', range.to);
    if (range.limit != null) params = params.set('limit', String(range.limit));
    return params;
  }

  /** Absolute origin on the server, empty (relative) in the browser. */
  private baseUrl(): string {
    if (this.request) {
      const host = this.request.headers.get('host');
      const proto = this.request.headers.get('x-forwarded-proto') ?? 'http';
      if (host) return `${proto}://${host}`;
    }
    return '';
  }
}
