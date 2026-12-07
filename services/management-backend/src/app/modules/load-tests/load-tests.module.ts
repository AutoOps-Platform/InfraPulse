import { Module, type DynamicModule } from '@nestjs/common';
import {
  LOAD_TEST_EXECUTOR,
  type LoadTestExecutorPort,
} from '../../../integrations/aws/load-test-lambda.adapter.js';
import { AuditModule } from '../audit/audit.module.js';
import { LoadTestsController } from './controllers/load-tests.controller.js';
import { LoadTestsRepository } from './repositories/load-tests.repository.js';
import { LoadTestsService } from './services/load-tests.service.js';

@Module({})
export class LoadTestsModule {
  static register(executor?: LoadTestExecutorPort): DynamicModule {
    return {
      module: LoadTestsModule,
      imports: [AuditModule],
      controllers: [LoadTestsController],
      providers: [
        LoadTestsRepository,
        LoadTestsService,
        { provide: LOAD_TEST_EXECUTOR, useValue: executor },
      ],
      exports: [LoadTestsService],
    };
  }
}
