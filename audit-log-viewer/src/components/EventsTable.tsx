import { useState } from 'react';
import { Badge, Box, Pagination, Table, Text } from '@contentful/f36-components';
import type { AuditEvent } from '../lib/events';

const ACTIVITY_VARIANT: Record<string, 'positive' | 'primary' | 'negative' | 'warning' | 'secondary'> = {
  Create: 'positive',
  Update: 'primary',
  Delete: 'negative',
  Import: 'warning',
  Export: 'warning',
};
const PAGE_SIZE = 25;

export const EventsTable = ({ events }: { events: AuditEvent[] }) => {
  const [page, setPage] = useState(0);
  // Clamp: filtering can shrink events below the current page's offset.
  const maxPage = Math.max(0, Math.ceil(events.length / PAGE_SIZE) - 1);
  const activePage = Math.min(page, maxPage);
  const pageEvents = events.slice(activePage * PAGE_SIZE, (activePage + 1) * PAGE_SIZE);
  return (
    <>
      <Table>
        <Table.Head>
          <Table.Row>
            <Table.Cell>Time (UTC)</Table.Cell>
            <Table.Cell>Action</Table.Cell>
            <Table.Cell>Actor</Table.Cell>
            <Table.Cell>Entity</Table.Cell>
            <Table.Cell>Space</Table.Cell>
            <Table.Cell>Request</Table.Cell>
          </Table.Row>
        </Table.Head>
        <Table.Body>
          {pageEvents.map((e, i) => (
            <Table.Row key={`${e.time}-${e.entityId}-${i}`}>
              <Table.Cell>
                <Text fontColor="colorTextMid" style={{ whiteSpace: 'nowrap' }}>
                  {e.timeIso.replace('T', ' ').slice(0, 19)}
                </Text>
              </Table.Cell>
              <Table.Cell>
                <Badge variant={ACTIVITY_VARIANT[e.activity] ?? 'secondary'}>{e.activity}</Badge>
              </Table.Cell>
              <Table.Cell>
                {e.actorName}
                {e.actorType === 'App' ? ' (app)' : ''}
              </Table.Cell>
              <Table.Cell>
                {e.entityType}
                {e.entityId ? ` · ${e.entityId}` : ''}
              </Table.Cell>
              <Table.Cell>{e.spaceName || '—'}</Table.Cell>
              <Table.Cell>
                <Text fontColor="colorTextLight" as="span">
                  {e.method} {e.path}
                </Text>
                {e.status ? ` → ${e.status}` : ''}
              </Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
      {events.length > PAGE_SIZE && (
        <Box marginTop="spacingM" marginBottom="spacingL">
          <Pagination
            activePage={activePage}
            onPageChange={setPage}
            itemsPerPage={PAGE_SIZE}
            totalItems={events.length}
          />
        </Box>
      )}
    </>
  );
};
