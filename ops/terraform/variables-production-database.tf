# Variables of production-database.tf.

variable "enable_production_database" {
  type        = bool
  default     = false
  description = "Create the PostgreSQL service that holds the databases of self-running projects' apps. Needs enable_production_pool."
}

variable "production_database_instance_class" {
  type        = string
  default     = "db.t4g.medium"
  description = "Class of the shared instance, and of the temporary copy a restore or drill makes. Its max_connections has to hold 35 for each of production_database_max_apps."
}

variable "production_database_multi_az" {
  type        = bool
  default     = true
  description = "Keep a standby in a second zone that takes over by itself. Turning it off halves the cost of the instance and leaves the apps without a database while a zone is down."
}

variable "production_database_max_apps" {
  type        = number
  default     = 10
  description = "Most apps with a database. The Hub refuses more."

  validation {
    condition     = var.production_database_max_apps >= 1 && floor(var.production_database_max_apps) == var.production_database_max_apps
    error_message = "production_database_max_apps must be a whole number of at least 1."
  }
}

variable "production_database_app_storage_gib" {
  type        = number
  default     = 5
  description = "Storage limit of one app. Its owner is told at 80% and at 100%. PostgreSQL does not enforce it."

  validation {
    condition     = var.production_database_app_storage_gib >= 1
    error_message = "production_database_app_storage_gib must be at least 1."
  }
}

variable "production_database_storage" {
  type        = object({ allocated = number, max = number })
  default     = { allocated = 50, max = 200 }
  description = "GiB of the instance at the start, and how far it grows by itself."

  validation {
    condition     = var.production_database_storage.allocated >= 20 && var.production_database_storage.max > var.production_database_storage.allocated
    error_message = "production_database_storage needs at least 20 GiB, and a max above allocated."
  }
}

variable "production_database_retention_days" {
  type        = number
  default     = 14
  description = "How far back an app's database can be restored."

  validation {
    # 0 would turn the backups off. 35 is the most RDS keeps.
    condition     = var.production_database_retention_days >= 7 && var.production_database_retention_days <= 35
    error_message = "production_database_retention_days must be from 7 to 35."
  }
}

variable "production_database_final_backup_days" {
  type        = number
  default     = 30
  description = "How long the last backup of a deleted project is kept."

  validation {
    condition     = var.production_database_final_backup_days >= var.production_database_retention_days
    error_message = "production_database_final_backup_days must not be below production_database_retention_days: the instance's own backups still hold the data that long."
  }
}

variable "production_database_subnet_cidr_blocks" {
  type        = list(string)
  default     = ["10.0.154.0/24", "10.0.155.0/24"]
  description = "Two subnets for the database only, in two zones. Must be within vpc_cidr_block and overlap no other subnet."

  validation {
    condition     = length(var.production_database_subnet_cidr_blocks) == 2
    error_message = "production_database_subnet_cidr_blocks needs two ranges: RDS wants two zones."
  }
}
