# Runs an app's deploy workflow, by default its release workflow on its latest release, whenever one of its SSM parameters is created or updated. For
# apps that read their parameters at deploy time, so that a change can't be left undeployed. It works however the
# parameter was changed: OpenTofu, the console or the CLI.
#
# It only sees parameters in the region it's deployed to, so give it a provider for that region.
#
# Before applying, create a GitHub App with "Actions: read and write" and "Contents: read" repository permissions,
# install it on the repositories, and put its private key in SSM as a SecureString:
#
#   aws ssm put-parameter --type SecureString --name <private_key_parameter_name> --value file://the-key.pem
#
# Each workflow needs a workflow_dispatch trigger, and should have a concurrency group, since changing several parameters
# starts it several times:
#
#   concurrency:
#     group: release
#     cancel-in-progress: false

terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
    archive = {
      source = "hashicorp/archive"
    }
  }
}

variable "name" {
  type        = string
  default     = "redeploy-on-ssm-change"
  description = "Name of the Lambda function and its related resources"
}

variable "targets" {
  type = map(object({
    repository = string
    workflow   = optional(string, "release.yml")
    # The branch or tag to deploy, for apps without releases. Point it at what's already deployed, so that a parameter
    # change doesn't ship new code.
    ref = optional(string)
    # workflow_dispatch inputs to pass, such as the stage to deploy
    inputs = optional(map(string), {})
  }))
  description = "What to redeploy, keyed by parameter path prefix, such as \"/rotator/production/\""

  validation {
    condition     = alltrue([for prefix in keys(var.targets) : startswith(prefix, "/") && endswith(prefix, "/")])
    error_message = "Each path prefix must start and end with a slash, so that it can't match a neighbouring path."
  }
}

variable "github_app_id" {
  type        = string
  description = "The GitHub App's client ID (or numeric app ID)"
}

variable "private_key_parameter_name" {
  type        = string
  description = "SecureString parameter holding the GitHub App's private key, encrypted with the default SSM key"

  validation {
    condition     = startswith(var.private_key_parameter_name, "/")
    error_message = "The parameter name must start with a slash."
  }
}

variable "alarm_actions" {
  type        = list(string)
  default     = []
  description = "ARNs (usually SNS topics) to notify when a redeploy can't be started"
}

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

data "archive_file" "function" {
  type        = "zip"
  source_file = "${path.module}/index.mjs"
  output_path = "${path.module}/.build/index.zip"
}

resource "aws_iam_role" "function" {
  name = "${var.name}-${data.aws_region.current.region}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "function" {
  role = aws_iam_role.function.name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = "arn:aws:ssm:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:parameter${var.private_key_parameter_name}"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.function.arn}:*"
      },
    ]
  })
}

resource "aws_cloudwatch_log_group" "function" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = 90
}

resource "aws_lambda_function" "function" {
  function_name    = var.name
  role             = aws_iam_role.function.arn
  runtime          = "nodejs24.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  timeout          = 30
  memory_size      = 256 # 128 left almost no headroom, and Lambda gives more CPU with more memory
  filename         = data.archive_file.function.output_path
  source_code_hash = data.archive_file.function.output_base64sha256

  environment {
    variables = {
      TARGETS                    = jsonencode(var.targets)
      GITHUB_APP_ID              = var.github_app_id
      PRIVATE_KEY_PARAMETER_NAME = var.private_key_parameter_name
    }
  }

  depends_on = [aws_cloudwatch_log_group.function, aws_iam_role_policy.function]
}

resource "aws_cloudwatch_event_rule" "parameter_change" {
  name = var.name

  event_pattern = jsonencode({
    source      = ["aws.ssm"]
    detail-type = ["Parameter Store Change"]
    detail = {
      name      = [for prefix in keys(var.targets) : { prefix = prefix }]
      operation = ["Create", "Update"]
    }
  })
}

resource "aws_cloudwatch_event_target" "function" {
  rule = aws_cloudwatch_event_rule.parameter_change.name
  arn  = aws_lambda_function.function.arn
}

resource "aws_lambda_permission" "events" {
  statement_id  = "AllowEventBridge"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.function.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.parameter_change.arn
}

# Fires when the function fails, including its two automatic retries
resource "aws_cloudwatch_metric_alarm" "errors" {
  alarm_name          = "${var.name}-errors"
  alarm_description   = "A redeploy after an SSM parameter change could not be started. See the function's logs."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.function.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = var.alarm_actions
}
