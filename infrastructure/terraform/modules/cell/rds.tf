# The enterprise database: PostgreSQL 16, Multi-AZ, encrypted, TLS required, continuous backup (point-in-time recovery) on.
# The administrator password is generated and kept by RDS in Secrets Manager; it never enters Terraform state or a variable. The
# application's own roles (helix_app, helix_backup, helix_restore) are created once with ops/db/roles.sql, see the module README.

resource "aws_db_subnet_group" "cell" {
  name       = local.name
  subnet_ids = local.database_subnet_ids
  tags       = local.tags
}

resource "aws_security_group" "database" {
  name_prefix = "${local.name}-db-"
  description = "PostgreSQL for ${local.name}: only from the cluster's nodes"
  vpc_id      = local.vpc_id
  tags        = merge(local.tags, { Name = "${local.name}-db" })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "database_from_nodes" {
  security_group_id            = aws_security_group.database.id
  referenced_security_group_id = local.node_sg_id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
  description                  = "PostgreSQL from the cluster's nodes"
}

resource "aws_db_parameter_group" "cell" {
  name_prefix = "${local.name}-pg16-"
  family      = "postgres16"
  description = "${local.name}: TLS required, slow statements logged"

  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
  parameter {
    name  = "log_min_duration_statement"
    value = "1000"
  }
  parameter {
    name  = "idle_in_transaction_session_timeout"
    value = "600000"
  }

  tags = local.tags

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_instance" "primary" {
  identifier     = local.name
  engine         = "postgres"
  engine_version = "16"
  instance_class = local.db_instance_type

  db_name  = "helix"
  username = "helix_admin"

  manage_master_user_password   = true
  master_user_secret_kms_key_id = aws_kms_key.cell.arn

  allocated_storage     = local.db_storage_gb
  max_allocated_storage = local.preset.max_storage_gb
  storage_type          = "gp3"
  storage_encrypted     = true
  kms_key_id            = aws_kms_key.cell.arn

  multi_az               = true
  db_subnet_group_name   = aws_db_subnet_group.cell.name
  vpc_security_group_ids = [aws_security_group.database.id]
  parameter_group_name   = aws_db_parameter_group.cell.name
  publicly_accessible    = false

  backup_retention_period      = var.db_backup_retention_days
  backup_window                = "20:00-21:00"
  maintenance_window           = "sun:21:30-sun:22:30"
  copy_tags_to_snapshot        = true
  delete_automated_backups     = false
  deletion_protection          = var.deletion_protection
  skip_final_snapshot          = false
  final_snapshot_identifier    = "${local.name}-final"
  auto_minor_version_upgrade   = true
  performance_insights_enabled = true

  performance_insights_kms_key_id = aws_kms_key.cell.arn

  enabled_cloudwatch_logs_exports = ["postgresql", "upgrade"]

  tags = local.tags
}

# Read replica for reporting and read-heavy work; the shared and large presets have one.
resource "aws_db_instance" "replica" {
  count = local.preset.replica ? 1 : 0

  identifier          = "${local.name}-replica"
  replicate_source_db = aws_db_instance.primary.identifier
  instance_class      = local.db_instance_type

  storage_type           = "gp3"
  storage_encrypted      = true
  kms_key_id             = aws_kms_key.cell.arn
  vpc_security_group_ids = [aws_security_group.database.id]
  parameter_group_name   = aws_db_parameter_group.cell.name
  publicly_accessible    = false

  auto_minor_version_upgrade   = true
  performance_insights_enabled = true

  performance_insights_kms_key_id = aws_kms_key.cell.arn

  skip_final_snapshot = true

  tags = local.tags
}
