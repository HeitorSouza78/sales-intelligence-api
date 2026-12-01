#!/usr/bin/env bash
set -euo pipefail

# Provisiona as filas Amazon SQS + DLQ, políticas de menor privilégio,
# Event Source Mappings (MaximumConcurrency=5, ReportBatchItemFailures)
# e troca segura das notificações do S3 na região us-east-2.
#
# Pré-requisitos: AWS CLI v2 autenticada + conta AWS com SQS liberado (sem SCP bloqueando).

REGION="${AWS_REGION:-us-east-2}"
ACCOUNT_ID="${AWS_ACCOUNT_ID:-$(aws sts get-caller-identity --query Account --output text)}"
BUCKET="${S3_BUCKET_NAME:-heitor-sales-intelligence-videos-dev}"
LAMBDA_VIDEO="${LAMBDA_VIDEO_NAME:-ProcessMeetingVideo}"
LAMBDA_AUDIO="${LAMBDA_AUDIO_NAME:-AnalyzeMeetingAudio}"
LAMBDA_ROLE="${LAMBDA_ROLE_NAME:-PowerUser-lambda-1}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> 1. Verificando permissão SQS em $REGION (Account $ACCOUNT_ID)..."
aws sqs list-queues --region "$REGION" >/dev/null

# Garante timeout mínimo de 60s na Lambda 1 (vídeos longos de 10–30 min) e VisibilityTimeout = 6x (360s)
TARGET_VIDEO_TIMEOUT="${LAMBDA_VIDEO_TIMEOUT:-60}"
CURRENT_VIDEO_TIMEOUT="$(aws lambda get-function-configuration --region "$REGION" --function-name "$LAMBDA_VIDEO" --query Timeout --output text)"
if (( CURRENT_VIDEO_TIMEOUT < TARGET_VIDEO_TIMEOUT )); then
  VIDEO_TIMEOUT="$TARGET_VIDEO_TIMEOUT"
else
  VIDEO_TIMEOUT="$CURRENT_VIDEO_TIMEOUT"
fi
AUDIO_TIMEOUT="$(aws lambda get-function-configuration --region "$REGION" --function-name "$LAMBDA_AUDIO" --query Timeout --output text)"
VIDEO_VISIBILITY=$(( VIDEO_TIMEOUT * 6 )) # >= 360s para timeout de 60s
AUDIO_VISIBILITY=$(( AUDIO_TIMEOUT * 6 ))
echo "    $LAMBDA_VIDEO timeout=${VIDEO_TIMEOUT}s -> VisibilityTimeout=${VIDEO_VISIBILITY}s"
echo "    $LAMBDA_AUDIO timeout=${AUDIO_TIMEOUT}s -> VisibilityTimeout=${AUDIO_VISIBILITY}s"

echo "==> 2. Criando DLQs..."
VIDEO_DLQ_URL="$(aws sqs create-queue --region "$REGION" --queue-name sales-intelligence-video-dlq --query QueueUrl --output text)"
AUDIO_DLQ_URL="$(aws sqs create-queue --region "$REGION" --queue-name sales-intelligence-audio-dlq --query QueueUrl --output text)"
VIDEO_DLQ_ARN="$(aws sqs get-queue-attributes --region "$REGION" --queue-url "$VIDEO_DLQ_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)"
AUDIO_DLQ_ARN="$(aws sqs get-queue-attributes --region "$REGION" --queue-url "$AUDIO_DLQ_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)"

echo "==> 3. Criando filas principais com RedrivePolicy (maxReceiveCount=3)..."
VIDEO_Q_URL="$(aws sqs create-queue --region "$REGION" --queue-name sales-intelligence-video-queue \
  --attributes "{\"VisibilityTimeout\":\"${VIDEO_VISIBILITY}\",\"RedrivePolicy\":\"{\\\"deadLetterTargetArn\\\":\\\"${VIDEO_DLQ_ARN}\\\",\\\"maxReceiveCount\\\":\\\"3\\\"}\"}" \
  --query QueueUrl --output text)"
AUDIO_Q_URL="$(aws sqs create-queue --region "$REGION" --queue-name sales-intelligence-audio-queue \
  --attributes "{\"VisibilityTimeout\":\"${AUDIO_VISIBILITY}\",\"RedrivePolicy\":\"{\\\"deadLetterTargetArn\\\":\\\"${AUDIO_DLQ_ARN}\\\",\\\"maxReceiveCount\\\":\\\"3\\\"}\"}" \
  --query QueueUrl --output text)"

VIDEO_Q_ARN="$(aws sqs get-queue-attributes --region "$REGION" --queue-url "$VIDEO_Q_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)"
AUDIO_Q_ARN="$(aws sqs get-queue-attributes --region "$REGION" --queue-url "$AUDIO_Q_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)"

echo "==> 4. Aplicando QueuePolicy de menor privilégio (somente S3 bucket + SourceAccount)..."
for PAIR in "${VIDEO_Q_URL}|${VIDEO_Q_ARN}" "${AUDIO_Q_URL}|${AUDIO_Q_ARN}"; do
  Q_URL="${PAIR%%|*}"
  Q_ARN="${PAIR##*|}"
  POLICY_JSON="$(sed -e "s|ARN_DA_FILA_SQS|${Q_ARN}|g" -e "s|290330817800|${ACCOUNT_ID}|g" -e "s|heitor-sales-intelligence-videos-dev|${BUCKET}|g" "$SCRIPT_DIR/../aws/sqs-queue-policy-s3.json")"
  aws sqs set-queue-attributes --region "$REGION" --queue-url "$Q_URL" \
    --attributes "{\"Policy\":$(python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))' <<< "$POLICY_JSON")}"
done

echo "==> 5. Aplicando política IAM na Role $LAMBDA_ROLE (Receive/Delete/GetQueueAttributes)..."
aws iam put-role-policy \
  --role-name "$LAMBDA_ROLE" \
  --policy-name SqsMainQueuesConsumer \
  --policy-document "file://$SCRIPT_DIR/../aws/iam-lambda-sqs-consumer-policy.json"

if (( CURRENT_VIDEO_TIMEOUT < VIDEO_TIMEOUT )); then
  echo "==> 5b. Ajustando timeout da Lambda $LAMBDA_VIDEO para ${VIDEO_TIMEOUT}s (após VisibilityTimeout=${VIDEO_VISIBILITY}s)..."
  aws lambda update-function-configuration \
    --region "$REGION" \
    --function-name "$LAMBDA_VIDEO" \
    --timeout "$VIDEO_TIMEOUT" >/dev/null
  aws lambda wait function-updated --region "$REGION" --function-name "$LAMBDA_VIDEO"
fi

echo "==> 6. Criando Event Source Mappings (BatchSize=1, ReportBatchItemFailures, MaximumConcurrency=5)..."
aws lambda create-event-source-mapping \
  --region "$REGION" \
  --function-name "$LAMBDA_VIDEO" \
  --event-source-arn "$VIDEO_Q_ARN" \
  --batch-size 1 \
  --function-response-types ReportBatchItemFailures \
  --scaling-config MaximumConcurrency=5

aws lambda create-event-source-mapping \
  --region "$REGION" \
  --function-name "$LAMBDA_AUDIO" \
  --event-source-arn "$AUDIO_Q_ARN" \
  --batch-size 1 \
  --function-response-types ReportBatchItemFailures \
  --scaling-config MaximumConcurrency=5

echo "==> 7. Atualizando notificações do S3 ($BUCKET -> SQS)..."
aws s3api put-bucket-notification-configuration \
  --bucket "$BUCKET" \
  --notification-configuration "file://$SCRIPT_DIR/../aws/s3-event-notifications-sqs.json"

echo "==> Pipeline SQS + DLQ provisionado com sucesso!"
