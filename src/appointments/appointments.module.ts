import { Module } from '@nestjs/common';
import { KeycloakAuthGuard } from '../auth/keycloak-auth.guard';
import { AppointmentsController } from './appointments.controller';
import { AppointmentsService } from './appointments.service';
import { N8nDocumentValidationService } from './n8n-document-validation.service';

@Module({
  controllers: [AppointmentsController],
  providers: [AppointmentsService, N8nDocumentValidationService, KeycloakAuthGuard],
  exports: [AppointmentsService],
})
export class AppointmentsModule {}
