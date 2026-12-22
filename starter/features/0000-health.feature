@card-0
Feature: Health
  An operator can see at a glance whether the service works, and what is broken.

  Scenario: Everything works
    Given the check "database" passes
    When the operator asks for the health
    Then the status is "ok"

  Scenario: One check fails
    Given the check "database" passes
    And the check "queue" fails
    When the operator asks for the health
    Then the status is "degraded"
    And "queue" is listed as failing
