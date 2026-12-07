-- Sprint 2 (DATA-08): Private Storage Buckets (`receipts`, `voice-notes`)
-- & Hardened `storage.objects` Row-Level Security (RLS) Policies.
-- Strictly aligned with requirements_spec.md (§3.4, §4 Storage Security, §5.5).

-- ============================================================================
-- 1. Provision Private Storage Buckets Idempotently
-- ============================================================================
INSERT INTO storage.buckets (
  id,
  name,
  public,
  file_size_limit,
  allowed_mime_types
)
VALUES
  (
    'receipts',
    'receipts',
    false,
    1048576, -- 1 MB
    ARRAY['image/jpeg', 'image/png', 'image/webp']
  ),
  (
    'voice-notes',
    'voice-notes',
    false,
    2097152, -- 2 MB
    ARRAY['audio/mp4']
  )
ON CONFLICT (id) DO UPDATE
SET
  name = EXCLUDED.name,
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- ============================================================================
-- 2. Hardened `storage.objects` RLS Policies
-- Note: `storage.objects` ships with RLS enabled in Supabase; `anon` has no
-- policies and is denied by default on both private buckets.
-- ============================================================================

-- 2a. `receipts` INSERT: Treasurer or Admin only, own `<auth.uid()>/<uuid>.<ext>` path
CREATE POLICY receipts_insert_treasurer_or_admin
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'receipts'
    AND auth.uid() IS NOT NULL
    AND public.current_user_role() IN ('treasurer', 'admin')
    AND position('..' in name) = 0
    AND name ~ ('^' || auth.uid()::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|jpeg|png|webp)$')
  );

-- 2b. `voice-notes` INSERT: Treasurer or Admin only, own `<auth.uid()>/<uuid>.m4a` path
CREATE POLICY voice_notes_insert_treasurer_or_admin
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (
    bucket_id = 'voice-notes'
    AND auth.uid() IS NOT NULL
    AND public.current_user_role() IN ('treasurer', 'admin')
    AND position('..' in name) = 0
    AND name ~ ('^' || auth.uid()::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.m4a$')
  );

-- 2c. `receipts` SELECT: Admin sees all; Member/Treasurer only for active
-- (`deleted_at IS NULL`) transactions, with bucket listing (`object.list`,
-- `object.list_v2`, and any `*list*` operation) denied.
CREATE POLICY receipts_select_active_tx_or_admin
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'receipts'
    AND (
      public.current_user_role() = 'admin'
      OR (
        public.current_user_role() IN ('member', 'treasurer')
        AND NOT storage.allow_any_operation(ARRAY['object.list', 'object.list_v2'])
        AND COALESCE(storage.operation(), '') NOT ILIKE '%list%'
        AND EXISTS (
          SELECT 1
          FROM public.transactions t
          WHERE t.receipt_storage_path = storage.objects.name
            AND t.deleted_at IS NULL
        )
      )
    )
  );

-- 2d. `voice-notes` SELECT: Admin sees all; Treasurer sees own `<auth.uid()>/` prefix only.
CREATE POLICY voice_notes_select_own_treasurer_or_admin
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'voice-notes'
    AND (
      public.current_user_role() = 'admin'
      OR (
        public.current_user_role() = 'treasurer'
        AND auth.uid() IS NOT NULL
        AND position('..' in name) = 0
        AND name LIKE (auth.uid()::text || '/%')
      )
    )
  );

-- 2e. `UPDATE` on `receipts` & `voice-notes`: Admin only (blocks Treasurer `upsert: true` overwrite).
CREATE POLICY storage_objects_update_admin_only
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (
    bucket_id IN ('receipts', 'voice-notes')
    AND public.current_user_role() = 'admin'
  )
  WITH CHECK (
    bucket_id IN ('receipts', 'voice-notes')
    AND public.current_user_role() = 'admin'
  );

-- 2f. `DELETE` on `receipts` & `voice-notes`: Admin only (`service_role` bypasses RLS for cleanup cron).
CREATE POLICY storage_objects_delete_admin_only
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (
    bucket_id IN ('receipts', 'voice-notes')
    AND public.current_user_role() = 'admin'
  );
