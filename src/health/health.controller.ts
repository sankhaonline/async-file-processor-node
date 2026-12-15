import { Controller, Get } from '@nestjs/common';

@Controller('actuator')
export class HealthController {
  @Get('health')
  health(): { status: 'UP' } {
    return { status: 'UP' };
  }
}
