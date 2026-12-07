import { Injectable } from '@nestjs/common';
import type { LoadTestRun, Prisma } from '../../../../generated/prisma/client.js';
import type { Tx } from '../../../prisma/prisma.service.js';

@Injectable()
export class LoadTestsRepository {
  list(tx: Tx, where: Prisma.LoadTestRunWhereInput, take: number): Promise<LoadTestRun[]> {
    return tx.loadTestRun.findMany({
      where,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take,
    });
  }

  findById(tx: Tx, id: string): Promise<LoadTestRun | null> {
    return tx.loadTestRun.findUnique({ where: { id } });
  }

  create(tx: Tx, data: Prisma.LoadTestRunUncheckedCreateInput): Promise<LoadTestRun> {
    return tx.loadTestRun.create({ data });
  }

  update(tx: Tx, id: string, data: Prisma.LoadTestRunUncheckedUpdateInput): Promise<LoadTestRun> {
    return tx.loadTestRun.update({ where: { id }, data });
  }

  delete(tx: Tx, id: string): Promise<LoadTestRun> {
    return tx.loadTestRun.delete({ where: { id } });
  }
}
