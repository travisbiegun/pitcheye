ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;

CREATE POLICY "allow_all_updates"
  ON public.invoices
  FOR UPDATE
  USING (true)
  WITH CHECK (true);
