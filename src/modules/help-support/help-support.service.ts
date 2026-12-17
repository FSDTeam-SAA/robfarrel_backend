import { Injectable, HttpException, HttpStatus, ForbiddenException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  HelpSupport,
  HelpSupportDocument,
  SupportAttachment,
} from './schemas/help-support.schema';
import {
  PropertyAnalysis,
  PropertyAnalysisDocument,
} from '../property-analysis/schemas/property-analysis.schema';
import { detectFileKind, removeTempFiles } from '../../common/uploads/file-signature.util';
import { CreateTicketDto, AddReplyDto, UpdateTicketStatusDto, GetTicketsQueryDto } from './dto/help-support.dto';
import { CloudinaryService } from '../../infrastructure/cloudinary/cloudinary.service';
import { generateTicketNumber } from '../../common/utils/ticket.util';
import { createFilter, createMeta, createPaginationInfo } from '../../common/utils/pagination.util';
import { SupportStatus } from '../../common/enums/support-status.enum';
import { RoleType } from '../../common/enums/role.enum';
import { NotificationService } from '../notification/notification.service';
import { NotificationType } from '../../common/enums/notification-type.enum';

// last reply on the ticket was written by an admin = customer has to answer
const lastReplyIsAdmin = {
  $eq: [{ $arrayElemAt: ['$replies.senderRole', -1] }, RoleType.ADMIN],
};

const fileLines = (files: SupportAttachment[] = []) =>
  files.map((file) => `${file.name}: ${file.url}`);

const isWaitingOnUser = (status: SupportStatus, replies: any[] = []) =>
  [SupportStatus.OPEN, SupportStatus.IN_REVIEW].includes(status) &&
  replies.length > 0 &&
  replies[replies.length - 1].senderRole === RoleType.ADMIN;

@Injectable()
export class HelpSupportService {
  constructor(
    @InjectModel(HelpSupport.name)
    private readonly helpSupportModel: Model<HelpSupportDocument>,
    @InjectModel(PropertyAnalysis.name)
    private readonly propertyModel: Model<PropertyAnalysisDocument>,
    private readonly cloudinaryService: CloudinaryService,
    private readonly notifications: NotificationService,
  ) {}

  // ─── Landlord/Tenant: Create ticket ────────────────────
  async create(userId: string, dto: CreateTicketDto, files: Express.Multer.File[] = []) {
    const attachments = await this.storeFiles(userId, files);
    const project = dto.project
      ? await this.propertyModel
          .findOne({ _id: dto.project, user: new Types.ObjectId(String(userId)) })
          .select('property.suite_name property.address')
          .lean()
      : null;

    let ticketNumber = generateTicketNumber();
    // retry on the rare chance of a collision (unique index on ticketNumber)
    while (await this.helpSupportModel.exists({ ticketNumber })) {
      ticketNumber = generateTicketNumber();
    }

    const ticket = await this.helpSupportModel.create({
      ...dto,
      user: userId,
      ticketNumber,
      project: project?._id ?? null,
      projectName: project?.property?.suite_name || project?.property?.address || '',
      attachments,
      attachmentUrl: attachments[0]?.url ?? '',
    });

    await this.notifications.notifyAdmins({
      refId: ticket._id,
      type: NotificationType.NEW_TICKET,
      title: 'New Support Ticket',
      message: `${ticket.ticketNumber}: ${dto.subject} (${dto.priority.toLowerCase()} impact)`,
    });

    return { message: 'Support ticket created successfully', data: ticket };
  }

  /** JPG, PNG and PDF only, judged by the file's own first bytes. */
  private async storeFiles(
    userId: string,
    files: Express.Multer.File[],
  ): Promise<SupportAttachment[]> {
    try {
      const kinds = ['jpeg', 'png', 'pdf'];
      const rejected = files.find(
        (file) => !kinds.includes(detectFileKind(file.path, file.originalname) ?? ''),
      );
      if (rejected) {
        throw new HttpException(
          `${rejected.originalname}: attach a JPG, PNG or PDF file`,
          HttpStatus.BAD_REQUEST,
        );
      }
      return await Promise.all(
        files.map(async (file, index) => {
          const stored = await this.cloudinaryService.upload(
            file.path,
            `${userId}-${Date.now()}-${index}`,
            'help-support',
          );
          return { url: stored.url, name: file.originalname, size: file.size };
        }),
      );
    } finally {
      removeTempFiles(files);
    }
  }

  // ─── Landlord/Tenant: My tickets ────────────────────────
  async getMyTickets(userId: string) {
    const tickets = await this.helpSupportModel
      .find({ user: userId })
      .sort({ createdAt: -1 });
    return { message: 'Your tickets fetched successfully', data: tickets };
  }

  // ─── Admin: All tickets ─────────────────────────────────
  async getAllTickets(query: GetTicketsQueryDto): Promise<any> {
    const page = Number(query.page || 1);
    const limit = Number(query.limit || 10);
    const filter: Record<string, any> = createFilter(query.search, query.date, {
      searchField: 'subject',
    });
    if (query.priority) filter.priority = query.priority;

    if (query.status === 'WAITING_ON_USER') {
      filter.status = { $in: [SupportStatus.OPEN, SupportStatus.IN_REVIEW] };
      filter.$expr = lastReplyIsAdmin;
    } else if (query.status) {
      filter.status = query.status;
      // OPEN / IN_REVIEW exclude the tickets shown as "Waiting for User"
      if ([SupportStatus.OPEN, SupportStatus.IN_REVIEW].includes(query.status as SupportStatus)) {
        filter.$expr = { $not: [lastReplyIsAdmin] };
      }
    }

    const total = await this.helpSupportModel.countDocuments(filter);
    const rows = await this.helpSupportModel
      .find(filter)
      .populate('user', 'name email role')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    const tickets = rows.map(({ replies, ...ticket }) => {
      const waitingOnUser = isWaitingOnUser(ticket.status, replies);
      return {
        ...ticket,
        repliesCount: replies?.length || 0,
        waitingOnUser,
        displayStatus: waitingOnUser ? 'WAITING_ON_USER' : ticket.status,
      };
    });

    return {
      message: 'Tickets fetched successfully',
      meta: createMeta(page, limit, total),
      data: { tickets, paginationInfo: createPaginationInfo(page, limit, total) },
    };
  }

  // ─── Shared: Get single ticket (owner or admin) ────────
  async getById(ticketId: string, userId: string, role: RoleType) {
    const ticket = await this.helpSupportModel
      .findById(ticketId)
      .populate('user', 'name email role')
      .populate('replies.sender', 'name email role');

    if (!ticket) throw new HttpException('Ticket not found', HttpStatus.NOT_FOUND);

        if (role !== RoleType.ADMIN && ticket.user._id.toString() !== userId.toString()) {
      throw new ForbiddenException('You cannot access this ticket');
    }

    if (role !== RoleType.ADMIN) return { message: 'Ticket fetched successfully', data: ticket };

    // The admin screen shows one attachment and no project, so spell the rest out in the text.
    const view: any = ticket.toObject();
    view.description = [
      view.description,
      ...(view.projectName ? [`Project: ${view.projectName}`] : []),
      ...fileLines(view.attachments?.slice(1)),
    ].join('\n');
    view.replies = view.replies.map((reply: any) => ({
      ...reply,
      message: [reply.message, ...fileLines(reply.attachments)].join('\n'),
    }));
    return { message: 'Ticket fetched successfully', data: view };
  }

  // ─── Landlord/Tenant: Mark own ticket as resolved ───────
  async resolveOwn(ticketId: string, userId: string) {
    const ticket = await this.helpSupportModel.findById(ticketId);
    if (!ticket) throw new HttpException('Ticket not found', HttpStatus.NOT_FOUND);
    if (ticket.user.toString() !== userId.toString()) {
      throw new ForbiddenException('You cannot access this ticket');
    }
    if (ticket.status !== SupportStatus.CLOSED) {
      ticket.status = SupportStatus.RESOLVED;
      await ticket.save();
    }
    return { message: 'Ticket marked as resolved', data: ticket };
  }

  // ─── Admin only: Change status ──────────────────────────
  async updateStatus(ticketId: string, dto: UpdateTicketStatusDto) {
    const ticket = await this.helpSupportModel.findById(ticketId);
    if (!ticket) throw new HttpException('Ticket not found', HttpStatus.NOT_FOUND);

    ticket.status = dto.status;
    await ticket.save();

    await this.notifications.create({
      user: ticket.user,
      refId: ticket._id,
      type: NotificationType.TICKET_STATUS,
      title: 'Ticket Status Updated',
      message: `Your ticket ${ticket.ticketNumber} is now ${dto.status.replace(/_/g, ' ').toLowerCase()}.`,
    });

    return { message: 'Ticket status updated successfully', data: ticket };
  }

  // ─── Shared: Add reply (owner or admin, blocked if closed) ──
  async addReply(ticketId: string, userId: string, role: RoleType, dto: AddReplyDto, files: Express.Multer.File[] = []) {
    const ticket = await this.helpSupportModel.findById(ticketId);
    if (!ticket) throw new HttpException('Ticket not found', HttpStatus.NOT_FOUND);

        if (role !== RoleType.ADMIN && ticket.user.toString() !== userId.toString()) {
      throw new ForbiddenException('You cannot reply to this ticket');
    }

    if (ticket.status === SupportStatus.CLOSED) {
      throw new HttpException('This ticket is closed', HttpStatus.FORBIDDEN);
    }

    const attachments = await this.storeFiles(userId, files);
    ticket.replies.push({
      sender: userId as any,
      senderRole: role,
      message: dto.message,
      attachments,
    } as any);
    await ticket.save();

    if (role === RoleType.ADMIN) {
      await this.notifications.create({
        user: ticket.user,
        refId: ticket._id,
        type: NotificationType.TICKET_REPLY,
        title: 'New Reply on Your Ticket',
        message: `Support replied to ticket ${ticket.ticketNumber}.`,
      });
    } else {
      await this.notifications.notifyAdmins({
        refId: ticket._id,
        type: NotificationType.TICKET_CUSTOMER_REPLY,
        title: 'Customer Replied',
        message: `New reply on ticket ${ticket.ticketNumber}.`,
      });
    }

    return { message: 'Reply added successfully', data: ticket };
  }

  // ─── Admin: Summary cards ───────────────────────────────
  async getAdminCards() {
    const openOrReview = { status: { $in: [SupportStatus.OPEN, SupportStatus.IN_REVIEW] } };
    const [totalRequests, openReviewCount, waitingOnUser, resolvedClosed] = await Promise.all([
      this.helpSupportModel.countDocuments(),
      this.helpSupportModel.countDocuments(openOrReview),
      this.helpSupportModel.countDocuments({ ...openOrReview, $expr: lastReplyIsAdmin }),
      this.helpSupportModel.countDocuments({
        status: { $in: [SupportStatus.RESOLVED, SupportStatus.CLOSED] },
      }),
    ]);

    return {
      message: 'Support cards fetched successfully',
      data: {
        totalRequests,
        activeQueue: openReviewCount - waitingOnUser,
        waitingOnUser,
        resolvedClosed,
      },
    };
  }
}