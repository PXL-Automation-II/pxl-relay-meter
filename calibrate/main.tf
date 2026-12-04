# Calibration of the meter's work (docs/meter-contract.md section 1 in pxl-relay-dev): how long
# one unit of PBKDF2 work takes on one vCPU of a t3.small (x86) and a t4g.small (ARM), and how
# long the database's seal (pgcrypto bcrypt) takes on a db.t4g.micro at several costs.
# CPU only, no network load. Each instance prints its results to its console log, read with
#   aws ec2 get-console-output --profile pxl-relay --instance-id <id> --latest --output text
# Run in G99 (profile pxl-relay) for about 20 minutes, then terraform destroy.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.0" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
}

variable "profile" {
  description = "AWS CLI profile: pxl-relay (G99), never default"
  type        = string
  default     = "pxl-relay"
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

data "aws_ssm_parameter" "al2023" {
  for_each = { x86 = "x86_64", arm = "arm64" }
  name     = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-${each.value}"
}

resource "aws_security_group" "bench" {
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
  subnet_id                            = data.aws_subnets.default.ids[0]
  vpc_security_group_ids               = [aws_security_group.bench.id]
  instance_initiated_shutdown_behavior = "stop"
  metadata_options {
    http_tokens = "required"
  }
  user_data_replace_on_change = true
  user_data = templatefile("${path.module}/user-data.sh.tftpl", {
    bench   = local.bench
    db_host = each.value.db ? aws_db_instance.db.address : ""
    db_pass = each.value.db ? random_password.db.result : ""
  })
  tags = { Name = "pxl-relay-calibrate-${each.key}" }
}

output "instances" {
  value = { for k, i in aws_instance.bench : k => { id = i.id, type = i.instance_type } }
}
