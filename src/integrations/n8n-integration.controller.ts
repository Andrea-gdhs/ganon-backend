import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';

import { N8nApiKeyGuard } from './n8n-api-key.guard';
import { N8nIntegrationService } from './n8n-integration.service';

@Controller('integrations/n8n')
@UseGuards(N8nApiKeyGuard)
export class N8nIntegrationController {
  constructor(
    private readonly n8nIntegrationService: N8nIntegrationService,
  ) {}

  @Get('suppliers')
async getActiveSuppliers() {
  const items =
    await this.n8nIntegrationService.findActiveSuppliersForN8n();
  

  return { items };
}

@Get('diagnostic/purchase-orders/:orderNumber')
async consultarOrden(@Param('orderNumber') orderNumber: string) {
  return this.n8nIntegrationService.consultarOrdenDiagnostico(
    orderNumber,
  );
}

  @Post('purchase-orders/sync')
  async syncPurchaseOrder(@Body() body: unknown) {
    try {
      return await this.n8nIntegrationService.syncPurchaseOrder(body);
    } catch (error) {
      await this.n8nIntegrationService.notifyIntegrationError(
        'Sincronizacion Suitelet 9541',
        error,
      );
      throw error;
    }
  }

  @Post('purchase-orders/sync-complete')
  async syncCompletePurchaseOrders(@Body() body: unknown) {
    try {
      return await this.n8nIntegrationService.syncCompletePurchaseOrders(body);
    } catch (error) {
      await this.n8nIntegrationService.notifyIntegrationError(
        'Sincronizacion Suitelet 9693',
        error,
      );
      throw error;
    }
  }

  @Post('purchase-orders/update-status')
  async updatePurchaseOrderStatuses(@Body() body: unknown) {
    try {
      return await this.n8nIntegrationService.updatePurchaseOrderStatuses(body);
    } catch (error) {
      await this.n8nIntegrationService.notifyIntegrationError(
        'Actualizacion de estados de OC',
        error,
      );
      throw error;
    }
  }

  @Post('purchase-orders/compare-context')
  async getPurchaseOrdersCompareContext(@Body() body: unknown) {
    try {
      return await this.n8nIntegrationService.getPurchaseOrdersCompareContext(body);
    } catch (error) {
      await this.n8nIntegrationService.notifyIntegrationError(
        'Comparacion documental n8n',
        error,
      );
      throw error;
    }
  }
}