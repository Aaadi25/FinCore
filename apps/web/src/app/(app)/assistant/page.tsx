'use client';
import { Assistant } from '@/components/Assistant';
import { PageHeader } from '@/components/ui';

export default function AssistantPage() {
  return (
    <>
      <PageHeader title="FinCore Assistant" />
      <Assistant />
    </>
  );
}
