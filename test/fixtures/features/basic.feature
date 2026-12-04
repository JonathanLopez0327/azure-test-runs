@plan-1 @suite-2
Feature: Login

  Background:
    Given que abro la app

  @TC-5
  Scenario: Con tag
    When entro
    Then veo el menu

  Scenario: Sin tags
    When salgo

  Scenario Outline: Esquema
    When entro como "<user>"

    Examples:
      | user |
      | a    |
      | b    |
