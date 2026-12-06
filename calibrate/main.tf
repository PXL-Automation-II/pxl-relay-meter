# Calibration of the meter's work (docs/meter-contract.md section 1 in pxl-relay-dev): how long
# one unit of PBKDF2 work takes on one vCPU of a t3.small (x86) and a t4g.small (ARM), and how
# long the database's seal (pgcrypto bcrypt) takes on a db.t4g.micro at several costs.
# CPU only, no network load. Each instance prints its results to its console log, read with
#   aws ec2 get-console-output --instance-id <id> --latest --output text
# G99 can't run it (its organisation policy denies EC2), so it runs in a Learner Lab
# account (credentials from get-aws-creds.cmd in profile default) for about 20 minutes:
#   terraform apply -var expected_account=<the lab account id>
# then terraform destroy with the same -var, and delete the plan and state files it leaves.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.0" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
}

variable "profile" {
  description = "AWS CLI profile with the Learner Lab keys (get-aws-creds.cmd writes them to default)"
  type        = string
  default     = "default"
}

variable "expected_account" {
  description = "The Learner Lab account it runs in (no default: give it with -var): the stack refuses to run anywhere else"
  type        = string
}

variable "node_image" {
  description = "The meter's base image, as pinned in the Dockerfile: the bench runs in it"
  type        = string
  default     = "node:26.14.0-alpine3.25@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb"
}

data "aws_caller_identity" "current" {
  lifecycle {
    postcondition {
      condition     = self.account_id == var.expected_account
      error_message = "These credentials are not the lab account ${var.expected_account}."
    }
  }
}

provider "aws" {
  region  = "us-east-1"
  profile = var.profile
  default_tags {
    tags = { Project = "pxl-relay", Purpose = "meter-calibration", ManagedBy = "terraform" }
  }
}

data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
}

# The instances: us-east-1e offers neither t3 nor t4g, so they go in the first other zone.
data "aws_subnets" "bench" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
  filter {
    name   = "default-for-az"
    values = ["true"]
  }
  filter {
    name   = "availability-zone"
    values = ["us-east-1a", "us-east-1b", "us-east-1c", "us-east-1d", "us-east-1f"]
  }
}

data "aws_ssm_parameter" "al2023" {
  for_each = { x86 = "x86_64", arm = "arm64" }
  name     = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-${each.value}"
}

resource "aws_security_group" "bench" {
  depends_on  = [data.aws_caller_identity.current]
  name        = "pxl-relay-calibrate-bench"
  description = "Calibration instances: outbound only"
  vpc_id      = data.aws_vpc.default.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "db" {
  name        = "pxl-relay-calibrate-db"
  description = "Calibration database: PostgreSQL from the bench instances only"
  vpc_id      = data.aws_vpc.default.id
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.bench.id]
  }
}

# The password reaches the bench instance in its user data (readable through the instance
# metadata service on that instance and by account principals with ec2:DescribeInstanceAttribute):
# accepted for a stack of about 20 minutes with outbound-only instances, destroyed after the run.
resource "random_password" "db" {
  length  = 24
  special = false
}

resource "aws_db_subnet_group" "db" {
  name       = "pxl-relay-calibrate"
  subnet_ids = data.aws_subnets.default.ids
}

resource "aws_db_instance" "db" {
  identifier              = "pxl-relay-calibrate"
  engine                  = "postgres"
  engine_version          = "17"
  instance_class          = "db.t4g.micro"
  allocated_storage       = 20
  storage_type            = "gp3"
  db_name                 = "bench"
  username                = "bench"
  password                = random_password.db.result
  db_subnet_group_name    = aws_db_subnet_group.db.name
  vpc_security_group_ids  = [aws_security_group.db.id]
  publicly_accessible     = false
  backup_retention_period = 0
  skip_final_snapshot     = true
  apply_immediately       = true
}

locals {
  bench = file("${path.module}/bench.mjs")
  instances = {
    x86 = { type = "t3.small", ami = "x86", db = true }
    arm = { type = "t4g.small", ami = "arm", db = false }
  }
}

resource "aws_instance" "bench" {
  for_each                             = local.instances
  ami                                  = data.aws_ssm_parameter.al2023[each.value.ami].value
  instance_type                        = each.value.type
  subnet_id                            = sort(data.aws_subnets.bench.ids)[0]
  vpc_security_group_ids               = [aws_security_group.bench.id]
  instance_initiated_shutdown_behavior = "stop"
  metadata_options {
    http_tokens = "required"
  }
  user_data_replace_on_change = true
  user_data = templatefile("${path.module}/user-data.sh.tftpl", {
    bench      = local.bench
    node_image = var.node_image
    db_host    = each.value.db ? aws_db_instance.db.address : ""
    db_pass    = each.value.db ? random_password.db.result : ""
  })
  tags = { Name = "pxl-relay-calibrate-${each.key}" }
}

output "instances" {
  value = { for k, i in aws_instance.bench : k => { id = i.id, type = i.instance_type } }
}
