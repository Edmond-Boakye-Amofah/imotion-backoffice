import { IsNumber, IsPositive, IsString, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CompleteSessionDto {
  @ApiProperty({
    description: 'Session duration in seconds',
    example: 600,
    minimum: 1,
  })
  @IsNumber()
  @IsPositive()
  duration: number;

  @ApiPropertyOptional({
    description: 'Device acknowledgement string',
    example: 'ACK:COMPLETE:OK',
  })
  @IsString()
  @IsOptional()
  message?: string;
}
