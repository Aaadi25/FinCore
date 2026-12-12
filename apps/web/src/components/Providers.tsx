'use client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError } from '@/lib/api';

export function Providers({ children }: { children: React.ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { staleTime: 10_000, retry: (n, e) => !(e instanceof ApiError && e.status < 500) && n < 2, refetchOnWindowFocus: false },
          mutations: { retry: false }, // never auto-retry money movement; idempotency keys make manual retry safe
        },
      }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
