import { Controller, Get, Param, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { JobService } from './job.service';
import {
  authenticatedOwner,
  OidcGuard,
  type AuthenticatedRequest,
} from '../auth/oidc.guard';

@ApiTags('jobs')
@Controller('jobs')
@UseGuards(OidcGuard)
export class JobsController {
  constructor(private readonly jobService: JobService) {}

  @Get(':jobId')
  getJob(@Param('jobId') jobId: string, @Req() request: AuthenticatedRequest) {
    return this.jobService.getJob(jobId, authenticatedOwner(request));
  }
}
