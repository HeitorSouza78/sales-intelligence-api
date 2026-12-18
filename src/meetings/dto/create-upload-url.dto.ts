import { MediaType, MeetingSource } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB (vídeo)
export const MAX_AUDIO_FILE_SIZE_BYTES = 200 * 1024 * 1024; // 200 MB (áudio)

export const ALLOWED_AUDIO_MIME_TO_EXT: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/webm': 'webm',
};

export const ALLOWED_VIDEO_MIME_TO_EXT: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

export class CreateUploadUrlDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_FILE_SIZE_BYTES)
  fileSize!: number;

  @IsOptional()
  @IsEnum(MediaType)
  mediaType?: MediaType;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  contentType?: string;

  @IsOptional()
  @IsEnum(MeetingSource)
  source?: MeetingSource;

  @IsOptional()
  @IsUUID()
  playbookId?: string;

  @IsOptional()
  @IsBoolean()
  recordingConsentConfirmed?: boolean;

  @IsOptional()
  @IsUUID('4')
  caseId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  hearingLabel?: string;
}

export interface UploadUrlResponse {
  meetingId: string;
  uploadUrl: string;
  contentType: string;
  expiresInSeconds: number;
  requiredHeaders: Record<string, string>;
  mediaType: MediaType;
  mediaS3Key: string;
  requiresConfirmDispatch: boolean;
}

export interface ConfirmAudioUploadResponse {
  meetingId: string;
  dispatched: boolean;
  alreadyDispatched?: boolean;
  messageId?: string;
  reason?: string;
}
