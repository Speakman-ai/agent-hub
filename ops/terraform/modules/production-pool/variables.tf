variable "name" {
  type        = string
  description = "Name of the Auto Scaling group and prefix of everything else here."
}

variable "vpc_id" { type = string }

variable "vpc_cidr_block" {
  type        = string
  description = "The whole VPC. Hosts and apps can reach none of it."
}

variable "internet_gateway_id" { type = string }
variable "subnet_cidr_block" { type = string }
variable "availability_zone" { type = string }
variable "ami_id" { type = string }
variable "instance_type" { type = string }

variable "max_hosts" {
  type        = number
  description = "Most hosts the group may ever have, whatever the Hub asks for."
}

variable "root_volume_size" {
  type    = number
  default = 30
}

variable "data_volume_size" {
  type        = number
  description = "GiB of the disk under /var/lib/docker: app disks plus images."
}

variable "host_capacity" {
  type        = object({ cpus = number, memoryMib = number, diskGib = number })
  description = "What a host of this instance type and disk offers apps. Each host reports it to the Hub, so hosts from before and after a change are both counted right."
}

variable "image_uri" {
  type        = string
  description = "Image with the runner agent."
}

variable "aws_region" { type = string }
variable "hub_url" { type = string }
variable "hub_private_ip" {
  type        = string
  description = "Only so the host check can prove apps do not reach it."
}
variable "hub_port" { type = number }
variable "token_secret_arn" { type = string }

variable "allowed_private_destinations" {
  type        = list(object({ cidr = string, port = number }))
  default     = []
  description = "Private addresses apps may reach over TCP, for a service made for them such as their database. Everything else private stays refused."

  validation {
    condition = alltrue([
      for d in var.allowed_private_destinations :
      can(cidrnetmask(d.cidr)) && tonumber(split("/", d.cidr)[1]) >= 24 && d.port > 0 && d.port < 65536
    ])
    error_message = "Each allowed private destination needs an IPv4 range of /24 or smaller and a port."
  }
}

variable "tags" {
  type    = map(string)
  default = {}
}
