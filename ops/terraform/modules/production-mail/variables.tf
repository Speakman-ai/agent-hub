variable "name" { type = string }
variable "aws_region" { type = string }
variable "account_id" { type = string }
variable "vpc_id" { type = string }
variable "vpc_cidr_block" { type = string }
variable "internet_gateway_id" { type = string }
variable "subnet_cidr_block" { type = string }
variable "availability_zone" { type = string }

variable "pool_subnet_cidr_block" { type = string }
variable "pool_security_group_id" { type = string }
variable "edge_subnet_cidr_block" { type = string }
variable "edge_security_group_id" { type = string }

variable "ports" {
  type        = object({ apps = number, unsubscribe = number })
  description = "Where apps submit mail, and where the edge passes unsubscribe links on to."
}

variable "ami_id" { type = string }
variable "instance_type" { type = string }
variable "image_uri" { type = string }
variable "token_secret_arn" { type = string }
variable "hub_url" { type = string }

variable "protected_domains" {
  type        = list(string)
  description = "Domains of the account that no app mail may come from, whatever the relay is told."
}
variable "apps_base" { type = string }

variable "tags" {
  type    = map(string)
  default = {}
}
