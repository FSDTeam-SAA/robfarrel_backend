import {
  Controller,
  Post,
  Get,
  Put,
  Param,
  Query,
  Body,
  UseGuards,
  UseInterceptors,
  UploadedFiles,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { HelpSupportService } from './help-support.service';
import {
  CreateTicketDto,
  AddReplyDto,
  UpdateTicketStatusDto,
  GetTicketsQueryDto,
} from './dto/help-support.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RoleType } from '../../common/enums/role.enum';
import { tempDiskStorage } from '../../common/uploads/multer-storage';

/** Up to 5 files of 10 MB in the `attachment` field; JSON bodies pass through untouched. */
const attachments = () =>
  FilesInterceptor('attachment', 5, {
    storage: tempDiskStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
  });

@Controller('help-support')
@UseGuards(JwtAuthGuard)
export class HelpSupportController {
  constructor(private readonly helpSupportService: HelpSupportService) {}

  // ─── Landlord/Tenant: Create ticket ────────────────────
  @Post()
  @UseGuards(RolesGuard)
  @Roles(RoleType.LANDLORD, RoleType.TENANT)
  @UseInterceptors(attachments())
  @HttpCode(HttpStatus.CREATED)
  create(
    @CurrentUser('_id') userId: string,
    @Body() dto: CreateTicketDto,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    return this.helpSupportService.create(userId, dto, files);
  }

  // ─── Landlord/Tenant: My tickets ────────────────────────
  @Get('my-tickets')
  @UseGuards(RolesGuard)
  @Roles(RoleType.LANDLORD, RoleType.TENANT)
  getMyTickets(@CurrentUser('_id') userId: string) {
    return this.helpSupportService.getMyTickets(userId);
  }

  // ─── Admin: All tickets ─────────────────────────────────
  @Get('admin/all')
  @UseGuards(RolesGuard)
  @Roles(RoleType.ADMIN)
  getAllTickets(@Query() query: GetTicketsQueryDto) {
    return this.helpSupportService.getAllTickets(query);
  }

  // ─── Admin: Summary cards ───────────────────────────────
  @Get('admin/cards')
  @UseGuards(RolesGuard)
  @Roles(RoleType.ADMIN)
  getAdminCards() {
    return this.helpSupportService.getAdminCards();
  }

  // ─── Admin only: Change status ──────────────────────────
  @Put(':id/status')
  @UseGuards(RolesGuard)
  @Roles(RoleType.ADMIN)
  updateStatus(@Param('id') id: string, @Body() dto: UpdateTicketStatusDto) {
    return this.helpSupportService.updateStatus(id, dto);
  }

  // ─── Landlord/Tenant: Mark own ticket as resolved ───────
  @Put(':id/resolve')
  @UseGuards(RolesGuard)
  @Roles(RoleType.LANDLORD, RoleType.TENANT)
  resolve(@Param('id') id: string, @CurrentUser('_id') userId: string) {
    return this.helpSupportService.resolveOwn(id, userId);
  }

  // ─── Shared: Add reply ───────────────────────────────────
  @Post(':id/reply')
  @UseInterceptors(attachments())
  addReply(
    @Param('id') id: string,
    @CurrentUser('_id') userId: string,
    @CurrentUser('role') role: RoleType,
    @Body() dto: AddReplyDto,
    @UploadedFiles() files?: Express.Multer.File[],
  ) {
    return this.helpSupportService.addReply(id, userId, role, dto, files);
  }

  // ─── Shared: Single ticket detail (owner or admin) ─────
  // MUST be last — otherwise it would swallow /my-tickets and /admin/all
  @Get(':id')
  getById(@CurrentUser('_id') userId: string, @CurrentUser('role') role: RoleType, @Param('id') id: string) {
    return this.helpSupportService.getById(id, userId, role);
  }
}