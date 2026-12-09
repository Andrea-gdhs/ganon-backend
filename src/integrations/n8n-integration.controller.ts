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
    return this.n8nIntegrationService.syncPurchaseOrder(body);
  }

  @Post('purchase-orders/sync-complete')
  async syncCompletePurchaseOrders(@Body() body: unknown) {
    return this.n8nIntegrationService.syncCompletePurchaseOrders(body);
  }

  @Post('purchase-orders/update-status')
  async updatePurchaseOrderStatuses(@Body() body: unknown) {
    return this.n8nIntegrationService.updatePurchaseOrderStatuses(body);
  }

  @Post('purchase-orders/compare-context')
  async getPurchaseOrdersCompareContext(@Body() body: unknown) {
    return this.n8nIntegrationService.getPurchaseOrdersCompareContext(body);
  }
}