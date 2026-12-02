import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../../generated/prisma/client.js';
import type { Tx } from '../../../prisma/prisma.service.js';

@Injectable()
export class AiopsIncidentsRepository {
  list(tx: Tx, where: Prisma.AiopsIncidentWhereInput, take: number) {
    return tx.aiopsIncident.findMany({
      where,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take,
    });
  }

  findById(tx: Tx, id: string) {
    return tx.aiopsIncident.findUnique({ where: { id } });
  }

  findByApprovalId(tx: Tx, approvalId: string) {
    return tx.aiopsIncident.findUnique({ where: { approval_id: approvalId } });
  }

  create(tx: Tx, data: Prisma.AiopsIncidentCreateInput) {
    return tx.aiopsIncident.create({ data });
  }

  update(tx: Tx, id: string, data: Prisma.AiopsIncidentUpdateInput) {
    return tx.aiopsIncident.update({ where: { id }, data });
  }

  resolveByFingerprint(tx: Tx, fingerprint: string, now: Date) {
    return tx.aiopsIncident.updateMany({
      where: { fingerprint, alert_status: 'firing' },
      data: {
        alert_status: 'resolved',
        resolved_at: now,
        updated_at: now,
      },
    });
  }
}
