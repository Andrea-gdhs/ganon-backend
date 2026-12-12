import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { PortalAuthUser } from '../auth/auth.types';
import { KeycloakAuthGuard } from '../auth/keycloak-auth.guard';
import { AppointmentUpload, AppointmentsService } from './appointments.service';

function currentUser(request: Request): PortalAuthUser {
  if (!request.user) throw new ForbiddenException('No se pudo identificar al usuario.');
  return request.user;
}

@Controller('appointments')
@UseGuards(KeycloakAuthGuard)
export class AppointmentsController {
  constructor(private readonly appointments: AppointmentsService) {}

  @Get()
  list(@Req() request: Request) {
    return this.appointments.list(currentUser(request));
  }

  @Get('activity')
  activity(@Req() request: Request) {
    return this.appointments.activity(currentUser(request));
  }

  @Get('notifications')
  notifications(@Req() request: Request) {
    return this.appointments.notifications(currentUser(request));
  }

  @Post('notifications/:id/read')
  markNotificationRead(@Req() request: Request, @Param('id') id: string) {
    return this.appointments.markNotificationRead(currentUser(request), id);
  }

  @Get('availability')
  availability(@Req() request: Request, @Query('date') date: string) {
    return this.appointments.availability(currentUser(request), date);
  }

  @Get('reservations/active')
  activeReservation(@Req() request: Request) {
    return this.appointments.activeReservation(currentUser(request));
  }

  @Post('reservations')
  reserve(@Req() request: Request, @Body() body: unknown) {
    return this.appointments.reserve(currentUser(request), body);
  }

  @Post('reservations/:id/confirm')
  @UseInterceptors(
    FilesInterceptor('files'),
  )
  confirm(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
    @UploadedFiles() files: AppointmentUpload[] = [],
  ) {
    return this.appointments.confirm(currentUser(request), id, body, files);
  }

  @Put(':id/receipts/:orderNumber')
  saveReceipt(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('orderNumber') orderNumber: string,
    @Body() body: unknown,
  ) {
    return this.appointments.saveReceipt(
      currentUser(request),
      id,
      orderNumber,
      body,
    );
  }

  @Get(':id/documents/:documentId')
  async document(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('documentId') documentId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const document = await this.appointments.getDocument(
      currentUser(request),
      id,
      documentId,
    );
    response.setHeader('Content-Type', document.mimeType);
    response.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(document.fileName)}`,
    );
    response.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(document.stream);
  }

  @Delete('reservations/:id')
  release(@Req() request: Request, @Param('id') id: string) {
    return this.appointments.release(currentUser(request), id);
  }

  @Post(':id/cancel')
  cancel(@Req() request: Request, @Param('id') id: string) {
    return this.appointments.cancel(currentUser(request), id);
  }

  @Post(':id/reschedule')
  reschedule(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.appointments.reschedule(currentUser(request), id, body);
  }

  @Post(':id/retry-validation')
  retryValidation(@Req() request: Request, @Param('id') id: string) {
    return this.appointments.retryValidation(currentUser(request), id);
  }

  @Get(':id/documents')
  listAppointmentDocuments(
    @Req() request: Request,
    @Param('id') id: string,
  ) {
    return this.appointments.listAppointmentDocuments(
      currentUser(request),
      id,
    );
  }

  @Delete(':id/documents/:documentId')
  excludeDocument(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('documentId') documentId: string,
  ) {
    return this.appointments.excludeDocument(
      currentUser(request),
      id,
      documentId,
    );
  }

  @Post(':id/confirm-price-tolerance')
  confirmPriceTolerance(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.appointments.confirmPriceTolerance(
      currentUser(request),
      id,
      body,
    );
  }

  @Post(':id/revalidate-documents')
  revalidateDocuments(
    @Req() request: Request,
    @Param('id') id: string,
  ) {
    return this.appointments.revalidateDocuments(
      currentUser(request),
      id,
    );
  }

  @Post(':id/accept-equivalence')
  acceptEquivalence(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.appointments.acceptEquivalenceAndRevalidate(currentUser(request), id, body);
  }
}
