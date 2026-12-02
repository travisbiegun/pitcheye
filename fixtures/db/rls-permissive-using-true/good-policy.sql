ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;

CREATE POLICY "tenant_updates_own_invoices"
  ON public.invoices
  FOR UPDATE
  USING (auth.uid()::text = owner_id)
  WITH CHECK (auth.uid()::text = owner_id);
