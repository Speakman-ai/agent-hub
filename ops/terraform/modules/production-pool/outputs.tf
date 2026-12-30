output "subnet_id" {
  value = aws_subnet.pool.id
}

output "security_group_id" {
  value = aws_security_group.pool.id
}

output "network_acl_id" {
  description = "Rule numbers below 100 are free for traffic a later part of the pool needs."
  value       = aws_network_acl.pool.id
}
