import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import {
  PropertyAnalysisService,
  PropertyViewer,
} from './property-analysis.service';
import { PropertyAccessGuard } from './property-access.guard';
import {
  CreatePropertyAnalysisDto,
  UpdatePropertyAnalysisDto,
} from './dto/property-analysis.dto';
import { QueryPropertyAnalysisDto } from './dto/query-property-analysis.dto';
import { UploadAssetsDto } from './dto/property-asset.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RoleType } from '../../common/enums/role.enum';
import { tempDiskStorage } from '../../common/uploads/multer-storage';

const viewerOf = (req: any): PropertyViewer => ({
  userId: req.user ? String(req.user._id) : null,
  isAdmin: req.user?.role === RoleType.ADMIN,
  isService: req.isServiceReader === true,
});

/** Landlords and tenants reach only their own analyses; admins reach all of them. */
@Controller('property-analyses')
export class PropertyAnalysisController {
  constructor(
    private readonly propertyAnalysisService: PropertyAnalysisService,
  ) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  create(@Req() req: any, @Body() dto: CreatePropertyAnalysisDto) {
    return this.propertyAnalysisService.create(viewerOf(req), dto);
  }

  @Get()
  @UseGuards(PropertyAccessGuard)
  findAll(@Req() req: any, @Query() query: QueryPropertyAnalysisDto) {
    return this.propertyAnalysisService.findAll(viewerOf(req), query);
  }

  @Get('user/:userId')
  @UseGuards(JwtAuthGuard)
  findByUserId(
    @Req() req: any,
    @Param('userId') userId: string,
    @Query() query: QueryPropertyAnalysisDto,
  ) {
    return this.propertyAnalysisService.findByUserId(viewerOf(req), userId, query);
  }

  @Get(':id')
  @UseGuards(PropertyAccessGuard)
  findById(@Req() req: any, @Param('id') id: string) {
    return this.propertyAnalysisService.findById(viewerOf(req), id);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  update(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UpdatePropertyAnalysisDto,
  ) {
    return this.propertyAnalysisService.update(viewerOf(req), id, dto);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  delete(@Req() req: any, @Param('id') id: string) {
    return this.propertyAnalysisService.delete(viewerOf(req), id);
  }

  // ─── AI results of one analysis ─────────────────────────
  @Get(':id/renderings')
  @UseGuards(JwtAuthGuard)
  renderings(@Req() req: any, @Param('id') id: string) {
    return this.propertyAnalysisService.renderings(viewerOf(req), id);
  }

  @Get(':id/market')
  @UseGuards(JwtAuthGuard)
  market(@Req() req: any, @Param('id') id: string) {
    return this.propertyAnalysisService.market(viewerOf(req), id);
  }

  // ─── Photos and floor plans ─────────────────────────────
  @Post(':id/assets')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FilesInterceptor('files', 10, {
      storage: tempDiskStorage(),
      limits: { fileSize: 25 * 1024 * 1024 },
    }),
  )
  addAssets(
    @Req() req: any,
    @Param('id') id: string,
    @Body() dto: UploadAssetsDto,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    return this.propertyAnalysisService.addAssets(viewerOf(req), id, dto.kind, files ?? []);
  }

  @Delete(':id/assets/:assetId')
  @UseGuards(JwtAuthGuard)
  removeAsset(
    @Req() req: any,
    @Param('id') id: string,
    @Param('assetId') assetId: string,
  ) {
    return this.propertyAnalysisService.removeAsset(viewerOf(req), id, assetId);
  }

  // ─── Public report link ─────────────────────────────────
  @Post(':id/share')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  share(@Req() req: any, @Param('id') id: string) {
    return this.propertyAnalysisService.share(viewerOf(req), id);
  }

  @Delete(':id/share')
  @UseGuards(JwtAuthGuard)
  unshare(@Req() req: any, @Param('id') id: string) {
    return this.propertyAnalysisService.unshare(viewerOf(req), id);
  }
}

/** Read-only report for anyone holding a share link. */
@Controller('shared-reports')
export class SharedReportController {
  constructor(
    private readonly propertyAnalysisService: PropertyAnalysisService,
  ) {}

  @Get(':token')
  sharedReport(@Param('token') token: string) {
    return this.propertyAnalysisService.sharedReport(token);
  }
}
