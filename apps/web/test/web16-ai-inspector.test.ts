import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_INSPECTOR_PAGE_SIZE,
  type AiParseLogRow,
  type AiParseLogsQueryClient,
  buildAiInspectorHref,
  createAudioLoadGuard,
  createVoiceNoteSignedUrl,
  DEFAULT_AI_INSPECTOR_FILTERS,
  fetchAiParseLogsPage,
  formatConfirmedDiffEntries,
  formatRawAiResponseJson,
  formatSkippedEntryIndices,
  getAiLogPreviewText,
  getVoiceAudioState,
  parseAiInspectorSearchParams,
  sanitizePostgrestIlikeTerm,
  VOICE_NOTE_SIGNED_URL_TTL_SECONDS,
  VOICE_NOTES_BUCKET,
  type VoiceStorageClient,
} from '@/lib/admin/ai-inspector';

const mockUsePathname = vi.fn<() => string>(() => '/admin/ai-inspector');
const mockRouterReplace = vi.fn();
const mockRouterRefresh = vi.fn();
const mockRequireWebSession = vi.fn();
const mockCreateServerCookieClient = vi.fn();
const mockGetBrowserSupabaseClient = vi.fn();

vi.mock('next/navigation', () => ({
  usePathname: () => mockUsePathname(),
  useRouter: () => ({
    replace: mockRouterReplace,
    refresh: mockRouterRefresh,
    push: vi.fn(),
  }),
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => React.createElement('a', { href, ...rest }, children),
}));

vi.mock('@/components/sign-out-button', () => ({
  SignOutButton: ({ label }: { label?: string }) =>
    React.createElement('button', { type: 'button' }, label ?? 'Sign Out'),
}));

vi.mock('@/lib/auth/session', () => ({
  requireWebSession: (...args: unknown[]) => mockRequireWebSession(...args),
}));

vi.mock('@/lib/supabase/clients', () => ({
  createServerCookieClient: () => mockCreateServerCookieClient(),
}));

vi.mock('@/lib/supabase/browser', () => ({
  getBrowserSupabaseClient: () => mockGetBrowserSupabaseClient(),
}));

import { AiInspectorClient } from '@/app/admin/ai-inspector/ai-inspector-client';
import AdminAiInspectorPage from '@/app/admin/ai-inspector/page';
import { AdminShell } from '@/components/admin-shell';

function makeSampleLog(overrides: Partial<AiParseLogRow> = {}): AiParseLogRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    client_request_id: '22222222-2222-4222-8222-222222222222',
    input_mode: 'voice',
    status: 'confirmed',
    parsed_entry_count: 1,
    audio_storage_path: 'uid-1/note.m4a',
    audio_purged_at: null,
    raw_text_input: null,
    transcript: 'Paid 500 for watchman',
    raw_ai_response: { entries: [{ amount_paise: 50000 }] },
    final_confirmed_diff: {
      '0': {
        amount_paise: { before: 50000, after: 55000 },
      },
    },
    skipped_entry_indices: [1],
    model_name: 'gemini-2.5-flash',
    latency_ms: 820,
    error_message: null,
    created_by: '33333333-3333-4333-8333-333333333333',
    created_at: '2026-12-20T10:00:00.000Z',
    ...overrides,
  };
}

describe('WEB-16 AI Inspector — filter parsing & URL building', () => {
  it('parses defaults when searchParams are empty', () => {
    expect(parseAiInspectorSearchParams({})).toEqual({
      status: 'all',
      input_mode: 'all',
      search: '',
      page: 1,
    });
  });

  it('parses valid status, input_mode, search, and page values', () => {
    expect(
      parseAiInspectorSearchParams({
        status: 'partially_confirmed',
        input_mode: 'voice',
        search: '  plumber bill  ',
        page: '3',
      }),
    ).toEqual({
      status: 'partially_confirmed',
      input_mode: 'voice',
      search: 'plumber bill',
      page: 3,
    });
  });

  it('gracefully falls back to defaults on invalid or array params', () => {
    expect(
      parseAiInspectorSearchParams({
        status: 'invalid_status',
        input_mode: 'audio',
        search: ['first match', 'second'],
        page: '-2',
      }),
    ).toEqual({
      status: 'all',
      input_mode: 'all',
      search: 'first match',
      page: 1,
    });
  });

  it('builds canonical URLs omitting default filter values', () => {
    expect(
      buildAiInspectorHref({
        status: 'all',
        input_mode: 'all',
        search: '   ',
        page: 1,
      }),
    ).toBe('/admin/ai-inspector');

    expect(
      buildAiInspectorHref({
        status: 'failed',
        input_mode: 'text',
        search: 'timeout',
        page: 2,
      }),
    ).toBe('/admin/ai-inspector?status=failed&input_mode=text&search=timeout&page=2');
  });

  it('sanitizes PostgREST ilike terms safely', () => {
    expect(sanitizePostgrestIlikeTerm('100% (cash, upi)_test')).toBe('100\\% cash upi \\_test');
  });
});

describe('WEB-16 AI Inspector — getVoiceAudioState', () => {
  it('returns "text" for text input_mode', () => {
    expect(
      getVoiceAudioState({
        input_mode: 'text',
        audio_purged_at: null,
        audio_storage_path: null,
      }),
    ).toBe('text');
  });

  it('returns "purged" when audio_purged_at is set', () => {
    expect(
      getVoiceAudioState({
        input_mode: 'voice',
        audio_purged_at: '2026-12-20T00:00:00.000Z',
        audio_storage_path: 'user-1/note.m4a',
      }),
    ).toBe('purged');
  });

  it('returns "purged" when audio_storage_path is null or blank', () => {
    expect(
      getVoiceAudioState({
        input_mode: 'voice',
        audio_purged_at: null,
        audio_storage_path: null,
      }),
    ).toBe('purged');

    expect(
      getVoiceAudioState({
        input_mode: 'voice',
        audio_purged_at: null,
        audio_storage_path: '   ',
      }),
    ).toBe('purged');
  });

  it('returns "available" when voice log has non-empty storage path and audio_purged_at is null', () => {
    expect(
      getVoiceAudioState({
        input_mode: 'voice',
        audio_purged_at: null,
        audio_storage_path: 'user-1/2026-12-20/req-1.m4a',
      }),
    ).toBe('available');
  });
});

describe('WEB-16 AI Inspector — createVoiceNoteSignedUrl', () => {
  it('calls storage.from("voice-notes").createSignedUrl with exact 300s TTL', async () => {
    const createSignedUrl = vi.fn().mockResolvedValue({
      data: { signedUrl: 'https://example.supabase.co/storage/v1/object/sign/voice-notes/a.m4a?token=abc' },
      error: null,
    });
    const from = vi.fn().mockReturnValue({ createSignedUrl });
    const supabase: VoiceStorageClient = { storage: { from } };

    const result = await createVoiceNoteSignedUrl(supabase, 'uid-1/note.m4a');

    expect(from).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledWith(VOICE_NOTES_BUCKET);
    expect(VOICE_NOTES_BUCKET).toBe('voice-notes');
    expect(createSignedUrl).toHaveBeenCalledTimes(1);
    expect(createSignedUrl).toHaveBeenCalledWith('uid-1/note.m4a', 300);
    expect(VOICE_NOTE_SIGNED_URL_TTL_SECONDS).toBe(300);
    expect(result).toEqual({
      ok: true,
      signedUrl: 'https://example.supabase.co/storage/v1/object/sign/voice-notes/a.m4a?token=abc',
      expiresInSeconds: 300,
    });
  });

  it('returns an error without calling storage when path is empty', async () => {
    const from = vi.fn();
    const supabase: VoiceStorageClient = { storage: { from } };

    const result = await createVoiceNoteSignedUrl(supabase, '   ');

    expect(from).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
  });

  it('handles Supabase storage errors and thrown exceptions cleanly', async () => {
    const createSignedUrlErr = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'Object not found' },
    });
    const supabaseErr: VoiceStorageClient = {
      storage: { from: vi.fn().mockReturnValue({ createSignedUrl: createSignedUrlErr }) },
    };

    expect(await createVoiceNoteSignedUrl(supabaseErr, 'uid-1/missing.m4a')).toEqual({
      ok: false,
      error: 'Object not found',
    });

    const createSignedUrlThrow = vi.fn().mockRejectedValue(new Error('Network offline'));
    const supabaseThrow: VoiceStorageClient = {
      storage: { from: vi.fn().mockReturnValue({ createSignedUrl: createSignedUrlThrow }) },
    };

    expect(await createVoiceNoteSignedUrl(supabaseThrow, 'uid-1/note.m4a')).toEqual({
      ok: false,
      error: 'Network offline',
    });
  });
});

describe('WEB-16 AI Inspector — diff, skipped indices & raw JSON formatters', () => {
  it('formats final_confirmed_diff entries in numeric order with INR paise formatting', () => {
    const entries = formatConfirmedDiffEntries({
      '10': {},
      '2': {
        amount_paise: { before: 100000, after: 150050 },
        description: { before: 'Plumber', after: 'Plumber pipe repair' },
      },
      '0': {
        payment_mode: 'upi',
      },
    });

    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      entryKey: '0',
      entryIndex: 0,
      confirmedWithoutEdits: false,
      fields: [
        {
          field: 'payment_mode',
          label: 'Payment Mode',
          beforeDisplay: '—',
          afterDisplay: 'upi',
          hasBeforeAfter: false,
        },
      ],
    });
    expect(entries[1]).toMatchObject({
      entryKey: '2',
      entryIndex: 2,
      confirmedWithoutEdits: false,
      fields: [
        {
          field: 'amount_paise',
          label: 'Amount Paise',
          beforeDisplay: '₹1,000 (100000 paise)',
          afterDisplay: '₹1,500.50 (150050 paise)',
          hasBeforeAfter: true,
        },
        {
          field: 'description',
          label: 'Description',
          beforeDisplay: 'Plumber',
          afterDisplay: 'Plumber pipe repair',
          hasBeforeAfter: true,
        },
      ],
    });
    expect(entries[2]).toMatchObject({
      entryKey: '10',
      entryIndex: 10,
      confirmedWithoutEdits: true,
      fields: [],
    });
  });

  it('handles null/empty final_confirmed_diff and normalizes skipped indices', () => {
    expect(formatConfirmedDiffEntries(null)).toEqual([]);
    expect(formatConfirmedDiffEntries(undefined)).toEqual([]);
    expect(formatSkippedEntryIndices([2, 0, 2, -1, 1])).toEqual([0, 1, 2]);
    expect(formatSkippedEntryIndices(null)).toEqual([]);
  });

  it('pretty-prints raw_ai_response objects and JSON strings safely', () => {
    expect(formatRawAiResponseJson(null)).toBeNull();
    expect(formatRawAiResponseJson(undefined)).toBeNull();
    expect(formatRawAiResponseJson({ entries: [{ amount: 500 }] })).toBe(
      JSON.stringify({ entries: [{ amount: 500 }] }, null, 2),
    );
    expect(formatRawAiResponseJson('{"ok":true}')).toBe('{\n  "ok": true\n}');
    expect(formatRawAiResponseJson('plain text response')).toBe('plain text response');
  });

  it('computes truncated preview text with transcript > raw_text_input > error_message priority', () => {
    expect(
      getAiLogPreviewText({
        transcript: 'Paid Rs 500 for electrician',
        raw_text_input: 'ignored',
        error_message: 'ignored',
      }),
    ).toBe('Paid Rs 500 for electrician');

    expect(
      getAiLogPreviewText({
        transcript: null,
        raw_text_input: 'Maintenance 2500 for flat 101',
        error_message: null,
      }),
    ).toBe('Maintenance 2500 for flat 101');

    expect(
      getAiLogPreviewText({
        transcript: null,
        raw_text_input: null,
        error_message: 'Gemini API timeout after 15000ms',
      }),
    ).toBe('Gemini API timeout after 15000ms');

    expect(
      getAiLogPreviewText(
        {
          transcript: 'A very long transcript that should be truncated cleanly',
          raw_text_input: null,
          error_message: null,
        },
        20,
      ),
    ).toBe('A very long transcr…');
  });
});

describe('WEB-16 AI Inspector — fetchAiParseLogsPage', () => {
  it('applies filters, ordering, and pagination range cleanly', async () => {
    const sampleRow: AiParseLogRow = {
      id: '11111111-1111-4111-8111-111111111111',
      client_request_id: '22222222-2222-4222-8222-222222222222',
      input_mode: 'voice',
      status: 'confirmed',
      parsed_entry_count: 1,
      audio_storage_path: 'uid/note.m4a',
      audio_purged_at: null,
      raw_text_input: null,
      transcript: 'Paid 500 for watchman',
      raw_ai_response: { entries: [] },
      final_confirmed_diff: { '0': {} },
      skipped_entry_indices: [],
      model_name: 'gemini-2.5-flash',
      latency_ms: 820,
      error_message: null,
      created_by: '33333333-3333-4333-8333-333333333333',
      created_at: '2026-12-20T10:00:00.000Z',
    };

    const calls: Array<{ method: string; args: unknown[] }> = [];
    const builder = {
      eq(column: string, value: string) {
        calls.push({ method: 'eq', args: [column, value] });
        return builder;
      },
      or(filter: string) {
        calls.push({ method: 'or', args: [filter] });
        return builder;
      },
      order(column: string, options: { ascending: boolean }) {
        calls.push({ method: 'order', args: [column, options] });
        return builder;
      },
      range(from: number, to: number) {
        calls.push({ method: 'range', args: [from, to] });
        return builder;
      },
      then<TResult1 = unknown, TResult2 = never>(
        onfulfilled?:
          | ((value: { data: AiParseLogRow[]; error: null; count: number }) => TResult1 | PromiseLike<TResult1>)
          | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) {
        return Promise.resolve({ data: [sampleRow], error: null, count: 30 }).then(
          onfulfilled,
          onrejected,
        );
      },
    };

    const client: AiParseLogsQueryClient = {
      from: () => ({
        select: () => builder,
      }),
    };

    const result = await fetchAiParseLogsPage(
      client,
      { status: 'confirmed', input_mode: 'voice', search: 'watchman', page: 1 },
      AI_INSPECTOR_PAGE_SIZE,
    );

    expect(result.rows).toHaveLength(1);
    expect(result.totalCount).toBe(30);
    expect(result.hasMore).toBe(true);
    expect(calls).toEqual([
      { method: 'eq', args: ['status', 'confirmed'] },
      { method: 'eq', args: ['input_mode', 'voice'] },
      {
        method: 'or',
        args: ['transcript.ilike.%watchman%,raw_text_input.ilike.%watchman%,error_message.ilike.%watchman%'],
      },
      { method: 'order', args: ['created_at', { ascending: false }] },
      { method: 'order', args: ['id', { ascending: false }] },
      { method: 'range', args: [0, 24] },
    ]);
  });
});

describe('WEB-16 AI Inspector — createAudioLoadGuard stale-request protection', () => {
  it('invalidates an in-flight request when the drawer closes or switches to a different log', () => {
    const guard = createAudioLoadGuard('log-a');
    const tokenA = guard.begin('log-a');
    expect(guard.isCurrent(tokenA, 'log-a')).toBe(true);

    // User closes drawer while Log A request is still in flight
    guard.invalidate(null);
    expect(guard.isCurrent(tokenA, 'log-a')).toBe(false);

    // User opens Log B and starts a new request
    guard.invalidate('log-b');
    const tokenB = guard.begin('log-b');
    expect(guard.isCurrent(tokenA, 'log-a')).toBe(false);
    expect(guard.isCurrent(tokenA, 'log-b')).toBe(false);
    expect(guard.isCurrent(tokenB, 'log-b')).toBe(true);
  });

  it('invalidates an earlier request for the same log if re-opened or refreshed', () => {
    const guard = createAudioLoadGuard('log-a');
    const firstToken = guard.begin('log-a');
    const secondToken = guard.begin('log-a');

    expect(guard.isCurrent(firstToken, 'log-a')).toBe(false);
    expect(guard.isCurrent(secondToken, 'log-a')).toBe(true);
  });
});

describe('WEB-16 AI Inspector — AdminAiInspectorPage (page.tsx)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('enforces admin session, queries logs & display names, and makes zero storage calls', async () => {
    const sampleRow = makeSampleLog();
    const storageFrom = vi.fn();

    const builder = {
      eq: vi.fn().mockReturnThis(),
      or: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [sampleRow], error: null, count: 1 }),
    };

    mockRequireWebSession.mockResolvedValue({ user: { id: 'admin-1' }, profile: { role: 'admin' } });
    mockCreateServerCookieClient.mockResolvedValue({
      from: vi.fn(() => ({ select: vi.fn(() => builder) })),
      rpc: vi.fn().mockResolvedValue({
        data: [{ id: sampleRow.created_by, full_name: 'Asha Admin', role: 'admin' }],
        error: null,
      }),
      storage: { from: storageFrom },
    });

    const element = await AdminAiInspectorPage({
      searchParams: Promise.resolve({ status: 'confirmed', input_mode: 'voice', page: '1' }),
    });

    expect(mockRequireWebSession).toHaveBeenCalledWith(['admin']);
    expect(storageFrom).not.toHaveBeenCalled();

    const html = renderToStaticMarkup(element);
    expect(html).toContain('AI Parser Debug Inspector');
    expect(html).toContain('Asha Admin');
    expect(html).toContain(`data-testid="ai-inspector-row-${sampleRow.id}"`);
  });

  it('throws when get_active_user_display_names RPC fails', async () => {
    const builder = {
      eq: vi.fn().mockReturnThis(),
      or: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      range: vi.fn().mockResolvedValue({ data: [], error: null, count: 0 }),
    };

    mockRequireWebSession.mockResolvedValue({ user: { id: 'admin-1' }, profile: { role: 'admin' } });
    mockCreateServerCookieClient.mockResolvedValue({
      from: vi.fn(() => ({ select: vi.fn(() => builder) })),
      rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'RPC unavailable' } }),
    });

    await expect(
      AdminAiInspectorPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow('Failed loading active user display names: RPC unavailable');
  });
});

describe('WEB-16 AI Inspector — AdminShell navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the AI Inspector nav link and marks it active on /admin/ai-inspector', () => {
    mockUsePathname.mockReturnValue('/admin/ai-inspector');

    const html = renderToStaticMarkup(
      React.createElement(
        AdminShell,
        {
          profile: { full_name: 'Admin User', email: 'admin@example.com', role: 'admin' },
          pendingCount: 2,
          flaggedCount: 1,
          children: React.createElement('div', null, 'Inspector Content'),
        },
      ),
    );

    expect(html).toContain('href="/admin/ai-inspector"');
    expect(html).toContain('data-testid="admin-nav-ai-inspector"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('AI Inspector');
    expect(html).not.toContain('Upcoming Modules');
  });

  it('does not mark AI Inspector active when viewing /admin', () => {
    mockUsePathname.mockReturnValue('/admin');

    const html = renderToStaticMarkup(
      React.createElement(
        AdminShell,
        {
          profile: { full_name: 'Admin User', email: 'admin@example.com', role: 'admin' },
          pendingCount: 0,
          flaggedCount: 0,
          children: React.createElement('div', null, 'Overview'),
        },
      ),
    );

    expect(html).toMatch(/href="\/admin\/ai-inspector"[^>]*data-testid="admin-nav-ai-inspector"(?![^>]*aria-current="page")/);
  });
});

describe('WEB-16 AI Inspector — AiInspectorClient UI states', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders list table and makes zero browser Supabase / storage calls on initial render', () => {
    const row = makeSampleLog();
    const html = renderToStaticMarkup(
      React.createElement(AiInspectorClient, {
        initialPage: {
          rows: [row],
          totalCount: 1,
          page: 1,
          pageSize: AI_INSPECTOR_PAGE_SIZE,
          hasMore: false,
        },
        initialFilters: DEFAULT_AI_INSPECTOR_FILTERS,
        displayNameLookup: { [row.created_by]: 'Asha Admin' },
      }),
    );

    expect(mockGetBrowserSupabaseClient).not.toHaveBeenCalled();
    expect(html).toContain('data-testid="ai-inspector-list"');
    expect(html).toContain(`data-testid="ai-inspector-row-${row.id}"`);
    expect(html).toContain(`data-testid="ai-inspector-inspect-${row.id}"`);
    expect(html).toContain('data-testid="ai-inspector-filter-status"');
    expect(html).toContain('data-testid="ai-inspector-filter-input-mode"');
    expect(html).toContain('data-testid="ai-inspector-filter-search"');
    expect(html).toContain('1 log');
  });

  it('renders empty state messages for unfiltered and filtered views', () => {
    const unfilteredHtml = renderToStaticMarkup(
      React.createElement(AiInspectorClient, {
        initialPage: {
          rows: [],
          totalCount: 0,
          page: 1,
          pageSize: AI_INSPECTOR_PAGE_SIZE,
          hasMore: false,
        },
        initialFilters: DEFAULT_AI_INSPECTOR_FILTERS,
        displayNameLookup: {},
      }),
    );
    expect(unfilteredHtml).toContain('data-testid="ai-inspector-empty-state"');
    expect(unfilteredHtml).toContain('No AI parse logs recorded yet.');

    const filteredHtml = renderToStaticMarkup(
      React.createElement(AiInspectorClient, {
        initialPage: {
          rows: [],
          totalCount: 0,
          page: 1,
          pageSize: AI_INSPECTOR_PAGE_SIZE,
          hasMore: false,
        },
        initialFilters: { status: 'failed', input_mode: 'all', search: '', page: 1 },
        displayNameLookup: {},
      }),
    );
    expect(filteredHtml).toContain('No AI parse logs match the selected filters.');
    expect(filteredHtml).toContain('data-testid="ai-inspector-active-filter-count"');
  });

  it('renders lazy audio button (not <audio>) for available voice logs, plus diffs, skipped indices, and raw JSON', () => {
    const voiceLog = makeSampleLog({
      error_message: 'Partial parse warning',
    });

    const html = renderToStaticMarkup(
      React.createElement(AiInspectorClient, {
        initialPage: {
          rows: [voiceLog],
          totalCount: 1,
          page: 1,
          pageSize: AI_INSPECTOR_PAGE_SIZE,
          hasMore: false,
        },
        initialFilters: DEFAULT_AI_INSPECTOR_FILTERS,
        displayNameLookup: { [voiceLog.created_by]: 'Asha Admin' },
        initialSelectedLog: voiceLog,
      }),
    );

    expect(mockGetBrowserSupabaseClient).not.toHaveBeenCalled();
    expect(html).toContain('data-testid="load-audio-btn"');
    expect(html).toContain('Load &amp; Play Audio');
    expect(html).not.toContain('data-testid="voice-audio-player"');
    expect(html).toContain('data-testid="ai-log-transcript"');
    expect(html).toContain('Paid 500 for watchman');
    expect(html).toContain('data-testid="ai-log-error-message"');
    expect(html).toContain('Partial parse warning');
    expect(html).toContain('data-testid="skipped-indices"');
    expect(html).toContain('Entry #1');
    expect(html).toContain('data-testid="confirmed-diffs"');
    expect(html).toContain('₹500 (50000 paise)');
    expect(html).toContain('₹550 (55000 paise)');
    expect(html).toContain('data-testid="raw-ai-json"');
  });

  it('renders "Audio purged" without load button when voice audio is purged, and omits audio section for text logs', () => {
    const purgedLog = makeSampleLog({
      audio_purged_at: '2026-12-20T12:00:00.000Z',
    });

    const purgedHtml = renderToStaticMarkup(
      React.createElement(AiInspectorClient, {
        initialPage: {
          rows: [purgedLog],
          totalCount: 1,
          page: 1,
          pageSize: AI_INSPECTOR_PAGE_SIZE,
          hasMore: false,
        },
        initialFilters: DEFAULT_AI_INSPECTOR_FILTERS,
        displayNameLookup: {},
        initialSelectedLog: purgedLog,
      }),
    );

    expect(purgedHtml).toContain('data-testid="audio-purged-state"');
    expect(purgedHtml).toContain('Audio purged');
    expect(purgedHtml).not.toContain('data-testid="load-audio-btn"');

    const textLog = makeSampleLog({
      input_mode: 'text',
      audio_storage_path: null,
      audio_purged_at: null,
      transcript: null,
      raw_text_input: 'Received 2500 from Flat 101',
    });

    const textHtml = renderToStaticMarkup(
      React.createElement(AiInspectorClient, {
        initialPage: {
          rows: [textLog],
          totalCount: 1,
          page: 1,
          pageSize: AI_INSPECTOR_PAGE_SIZE,
          hasMore: false,
        },
        initialFilters: DEFAULT_AI_INSPECTOR_FILTERS,
        displayNameLookup: {},
        initialSelectedLog: textLog,
      }),
    );

    expect(textHtml).toContain('data-testid="ai-log-raw-text"');
    expect(textHtml).toContain('Received 2500 from Flat 101');
    expect(textHtml).not.toContain('data-testid="load-audio-btn"');
    expect(textHtml).not.toContain('data-testid="audio-purged-state"');
  });
});
