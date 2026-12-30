output "ipv4" {
  value = aws_eip.edge.public_ip
}

output "ipv6" {
  value = local.ipv6
}

output "security_group_id" {
  value = aws_security_group.edge.id
}

output "log_group" {
  value = aws_cloudwatch_log_group.requests.name
}

output "network_acl_id" {
  value = aws_network_acl.edge.id
}
