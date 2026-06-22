import { IsString, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class SessionMessageDto {
  @ApiPropertyOptional({
    description: 'Device acknowledgement string',
    example: 'ACK:PAUSE:OK',
  })
  @IsString()
  @IsOptional()
  message?: string;
}
