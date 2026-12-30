variable "name" { type = string }
variable "aws_region" { type = string }
variable "vpc_id" { type = string }
variable "vpc_cidr_block" { type = string }
variable "vpc_ipv6_cidr_block" { type = string }
variable "internet_gateway_id" { type = string }
variable "subnet_cidr_block" { type = string }
variable "availability_zone" { type = string }

variable "pool_subnet_cidr_block" { type = string }
variable "pool_security_group_id" { type = string }
variable "app_ports" {
  type        = object({ from = number, to = number })
  description = "Ports apps have on their hosts."
}

variable "ami_id" { type = string }
variable "instance_type" { type = string }
variable "image_uri" { type = string }
variable "apps_base" { type = string }
variable "zone_id" { type = string }
variable "log_days" { type = number }
variable "token_secret_arn" { type = string }
variable "hub_url" { type = string }
variable "acme_email" { type = string }

variable "pool_is_turned_on" { type = bool }

variable "tags" {
  type    = map(string)
  default = {}
}
