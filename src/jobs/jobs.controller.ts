import { Controller, Get, Param } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { JobService } from './job.service';

@ApiTags('jobs')
@Controller('jobs')
export class JobsController {
  constructor(private readonly jobService: JobService) {}

  @Get(':jobId')
  getJob(@Param('jobId') jobId: string) {
    return this.jobService.getJob(jobId);
  }
}
